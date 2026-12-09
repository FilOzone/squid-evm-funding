import {
  type Address,
  encodeFunctionData,
  erc20Abi,
  type Hash,
  type Hex,
} from "viem"
import {
  fetchSquidStatus,
  quoteSquidRoute,
  SquidQuoteRequestError,
} from "./squid.js"
import {
  NATIVE_TOKEN_ADDRESS,
  type SquidClientOptions,
  type SquidExecutionResult,
  type SquidFundingPlan,
  type SquidPriceQuote,
  type SquidPublicClient,
  type SquidQuote,
  type SquidWalletClient,
} from "./types.js"

type Transaction = { to: Address; data: Hex; value: bigint }
const MAX_POLL_INTERVAL_MS = 2_147_483_647
// measured fee drift between plan and executable refresh reached
// +4.38% (repro e516bf8); fees are dust in absolute terms, so 50% headroom
// removes the intermittent abort without meaningfully raising user cost.
const NATIVE_COST_HEADROOM_BPS = 5000n
const BASIS_POINTS = 10_000n
const PREFLIGHT_MAX_ATTEMPTS = 3
const PREFLIGHT_RETRY_DELAY_MS = 500
const MAX_RETRY_AFTER_MS = 5_000

export class SquidExecutionError extends Error {
  readonly requirementId: string
  readonly transactionHash?: Hash
  readonly transactionKind?: "approval" | "route"
  readonly completedRoutes: SquidExecutionResult["routes"]
  readonly nativeFee: bigint

  constructor(
    cause: unknown,
    context: {
      requirementId: string
      transactionHash?: Hash
      transactionKind?: "approval" | "route"
      completedRoutes: SquidExecutionResult["routes"]
      nativeFee: bigint
    },
  ) {
    const stage =
      context.transactionKind == null
        ? "earlier routes completed"
        : `the ${context.transactionKind} transaction was broadcast`
    super(
      `Execution failed after ${stage}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
    this.name = "SquidExecutionError"
    this.requirementId = context.requirementId
    if (context.transactionHash != null)
      this.transactionHash = context.transactionHash
    if (context.transactionKind != null)
      this.transactionKind = context.transactionKind
    this.completedRoutes = context.completedRoutes
    this.nativeFee = context.nativeFee
  }
}

export function maximumNativeRouteFee(reviewedFee: bigint) {
  if (reviewedFee < 0n)
    throw new Error("Reviewed native route fee must be non-negative")
  const headroom =
    (reviewedFee * NATIVE_COST_HEADROOM_BPS + BASIS_POINTS - 1n) / BASIS_POINTS
  return reviewedFee + headroom
}

function sameAddress(a: Address, b: Address) {
  return a.toLowerCase() === b.toLowerCase()
}

function native(token: Address) {
  return sameAddress(token, NATIVE_TOKEN_ADDRESS)
}

function routeNativeFees(
  quote: SquidPriceQuote,
  source: SquidFundingPlan["source"],
) {
  return quote.costs.reduce(
    (total, cost) =>
      total +
      (cost.kind === "fee" &&
      cost.token.chainId === source.chainId &&
      cost.token.address != null &&
      native(cost.token.address)
        ? cost.amount
        : 0n),
    0n,
  )
}

function routeNativeValue(
  quote: SquidPriceQuote,
  source: SquidFundingPlan["source"],
) {
  return (
    (native(source.token) ? quote.sourceAmount : 0n) +
    routeNativeFees(quote, source)
  )
}

function reviewedNativeValueCap(
  quote: SquidPriceQuote,
  source: SquidFundingPlan["source"],
) {
  const fees = routeNativeFees(quote, source)
  return (
    (native(source.token) ? quote.sourceAmount : 0n) +
    maximumNativeRouteFee(fees)
  )
}

function sleep(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds))
}

async function retryPreflight<T>(
  operation: () => Promise<T>,
  shouldRetry: (error: unknown) => boolean,
  wait: (milliseconds: number) => Promise<void>,
): Promise<T> {
  for (let attempt = 0; attempt < PREFLIGHT_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      if (attempt + 1 === PREFLIGHT_MAX_ATTEMPTS || !shouldRetry(error))
        throw error
      const requestedDelay =
        error instanceof SquidQuoteRequestError ? error.retryAfterMs : undefined
      await wait(
        requestedDelay == null
          ? PREFLIGHT_RETRY_DELAY_MS * (attempt + 1)
          : Math.min(requestedDelay, MAX_RETRY_AFTER_MS),
      )
    }
  }
  throw new Error("Preflight retry limit reached")
}

function retryableSquidQuoteError(error: unknown) {
  return (
    error instanceof TypeError ||
    (error instanceof SquidQuoteRequestError &&
      (error.status === 408 ||
        error.status === 425 ||
        error.status === 429 ||
        error.status >= 500))
  )
}

function assertQuote(
  planned: SquidPriceQuote,
  refreshed: SquidQuote,
  source: SquidFundingPlan["source"],
  target: Address,
  spender: Address,
  nativeRouteFeeSoFar: bigint,
  maxTotalNativeRouteFee: bigint,
  now: number,
) {
  if (
    refreshed.requirement.id !== planned.requirement.id ||
    refreshed.sourceAmount !== planned.sourceAmount ||
    refreshed.requirement.chainId !== planned.requirement.chainId ||
    !sameAddress(refreshed.requirement.token, planned.requirement.token) ||
    !sameAddress(
      refreshed.requirement.recipient,
      planned.requirement.recipient,
    ) ||
    refreshed.destinationAmount < planned.requirement.amount ||
    refreshed.id.trim() === "" ||
    !sameAddress(refreshed.target, target) ||
    (refreshed.approvalSpender != null &&
      !sameAddress(refreshed.approvalSpender, spender)) ||
    !/^0x(?:[0-9a-fA-F]{2})+$/.test(refreshed.data) ||
    !Number.isSafeInteger(refreshed.expiresAt) ||
    refreshed.expiresAt <= now ||
    refreshed.value !== routeNativeValue(refreshed, source) ||
    refreshed.value > reviewedNativeValueCap(planned, source) ||
    nativeRouteFeeSoFar + routeNativeFees(refreshed, source) >
      maxTotalNativeRouteFee
  )
    throw new Error("Refreshed Squid route failed execution trust checks")
}

async function balance(
  client: SquidPublicClient,
  token: Address,
  owner: Address,
) {
  if (native(token)) return client.getBalance({ address: owner })
  return client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [owner],
  })
}

async function prepare(
  publicClient: SquidPublicClient,
  walletClient: SquidWalletClient,
  transaction: Transaction,
  nonce: number,
  feeMode: "standard" | "op-stack",
  buffer: ((totalFee: bigint) => bigint) | undefined,
) {
  const request = await walletClient.prepareTransactionRequest({
    account: walletClient.account,
    chain: undefined,
    ...transaction,
    nonce,
  })
  const gas = request.gas
  const maxFeePerGas = request.maxFeePerGas
  const maxPriorityFeePerGas = request.maxPriorityFeePerGas
  const gasPrice = request.gasPrice
  const hasLegacyFee = gasPrice != null && gasPrice > 0n
  const hasEip1559Fee =
    maxFeePerGas != null &&
    maxPriorityFeePerGas != null &&
    maxFeePerGas > 0n &&
    maxPriorityFeePerGas >= 0n &&
    maxPriorityFeePerGas <= maxFeePerGas
  if (gas == null || gas <= 0n || (!hasLegacyFee && !hasEip1559Fee))
    throw new Error("Complete execution fee is unavailable")

  if (feeMode === "standard")
    return {
      fee:
        gas * (hasLegacyFee ? (gasPrice as bigint) : (maxFeePerGas as bigint)),
      request,
    }
  if (publicClient.estimateTotalFee == null || buffer == null)
    throw new Error("OP Stack total-fee accounting and buffer are required")
  const total = await publicClient.estimateTotalFee({
    account: walletClient.account.address,
    to: transaction.to,
    data: transaction.data,
    value: transaction.value,
    nonce,
    gas,
    ...(gasPrice == null ? {} : { gasPrice }),
    ...(maxFeePerGas == null ? {} : { maxFeePerGas }),
    ...(maxPriorityFeePerGas == null ? {} : { maxPriorityFeePerGas }),
  })
  const fee = buffer(total)
  if (fee < total)
    throw new Error("OP Stack fee buffer must not reduce the total fee")
  return { fee, request }
}

export async function executeSquidFunding(
  input: {
    plan: SquidFundingPlan
    maxNativeFee: bigint | "auto"
    maxTotalNativeRouteFee: bigint
    sourceBalanceFloor?: bigint
    nativeBalanceFloor?: bigint
    trustedTarget: Address
    trustedSpender: Address
    feeMode: "standard" | "op-stack"
    opStackFeeBuffer?: (totalFee: bigint) => bigint
    maxPollAttempts: number
    pollIntervalMs: number
  },
  dependencies: {
    publicClient: SquidPublicClient
    walletClient: SquidWalletClient
    destinationClient: SquidPublicClient
    squid: SquidClientOptions
    sleep?: (milliseconds: number) => Promise<void>
  },
): Promise<SquidExecutionResult> {
  const { plan } = input
  const explicitMaxNativeFee =
    typeof input.maxNativeFee === "bigint" ? input.maxNativeFee : null
  if (
    plan.quotes.length === 0 ||
    plan.maxSourceAmount <= 0n ||
    (explicitMaxNativeFee == null && input.maxNativeFee !== "auto") ||
    (explicitMaxNativeFee != null && explicitMaxNativeFee < 0n) ||
    typeof input.maxTotalNativeRouteFee !== "bigint" ||
    input.maxTotalNativeRouteFee < 0n ||
    (input.sourceBalanceFloor ?? 0n) < 0n ||
    (input.nativeBalanceFloor ?? 0n) < 0n ||
    plan.quotes.some(
      (quote) => quote.sourceAmount <= 0n || quote.requirement.amount <= 0n,
    ) ||
    (input.feeMode !== "standard" && input.feeMode !== "op-stack") ||
    !Number.isSafeInteger(input.maxPollAttempts) ||
    input.maxPollAttempts <= 0 ||
    !Number.isSafeInteger(input.pollIntervalMs) ||
    input.pollIntervalMs <= 0 ||
    input.pollIntervalMs > MAX_POLL_INTERVAL_MS
  )
    throw new Error("Execution limits and at least one quote are required")
  if (
    new Set(plan.quotes.map((quote) => quote.requirement.id)).size !==
    plan.quotes.length
  )
    throw new Error("Execution requirement IDs must be unique")
  const destinationChainIds = new Set(
    plan.quotes.map((quote) => quote.requirement.chainId),
  )
  if (destinationChainIds.size !== 1)
    throw new Error("All requirements must use one destination chain")

  const sourceAmount = plan.quotes.reduce(
    (total, quote) => total + quote.sourceAmount,
    0n,
  )
  if (sourceAmount > plan.maxSourceAmount)
    throw new Error("Execution would exceed the source-token cap")
  const plannedNativeRouteFee = plan.quotes.reduce(
    (total, quote) => total + routeNativeFees(quote, plan.source),
    0n,
  )
  if (plannedNativeRouteFee > input.maxTotalNativeRouteFee)
    throw new Error("Execution would exceed the total-native-route-fee cap")
  if ((await dependencies.publicClient.getChainId()) !== plan.source.chainId)
    throw new Error("Source RPC chain does not match the Squid source chain")
  if ((await dependencies.walletClient.getChainId()) !== plan.source.chainId)
    throw new Error("Wallet chain does not match the Squid source chain")
  if (!sameAddress(dependencies.walletClient.account.address, plan.owner))
    throw new Error("Wallet client does not control the requested account")
  const destinationChainId = destinationChainIds.values().next().value
  if (
    destinationChainId == null ||
    (await dependencies.destinationClient.getChainId()) !== destinationChainId
  )
    throw new Error("Destination RPC chain does not match the Squid route")

  const wait = dependencies.sleep ?? sleep
  const refresh = (quote: SquidPriceQuote) =>
    retryPreflight(
      () =>
        quoteSquidRoute(
          {
            owner: plan.owner,
            source: plan.source,
            requirement: quote.requirement,
            sourceAmount: quote.sourceAmount,
            slippage: plan.slippage,
          },
          dependencies.squid,
        ),
      retryableSquidQuoteError,
      wait,
    )
  const retryRpcRead = <T>(operation: () => Promise<T>) =>
    retryPreflight(operation, () => true, wait)
  const now = () => Math.floor((dependencies.squid.now ?? Date.now)() / 1000)
  let totalNativeFee = 0n
  let totalNativeRouteFee = 0n
  let committed = false
  let activeTransactionHash: Hash | undefined
  let activeTransactionKind: "approval" | "route" | undefined
  let minimumNonce: number | undefined
  let confirmedBlockNumber: bigint | undefined
  const routes: Array<{ requirementId: string; transactionHash: Hash }> = []
  const settledNonce = async () => {
    let observedLatest = -1
    let observedPending = -1
    for (let attempt = 0; attempt < PREFLIGHT_MAX_ATTEMPTS; attempt += 1) {
      try {
        const nonceCounts = await Promise.all([
          dependencies.publicClient.getTransactionCount({
            address: plan.owner,
            blockTag: "latest",
          }),
          dependencies.publicClient.getTransactionCount({
            address: plan.owner,
            blockTag: "pending",
          }),
        ])
        observedLatest = nonceCounts[0]
        observedPending = nonceCounts[1]
        if (
          observedLatest === observedPending &&
          (minimumNonce == null || observedPending >= minimumNonce)
        )
          return observedPending
      } catch (error) {
        if (attempt + 1 === PREFLIGHT_MAX_ATTEMPTS) throw error
      }
      if (attempt + 1 < PREFLIGHT_MAX_ATTEMPTS)
        await wait(PREFLIGHT_RETRY_DELAY_MS * (attempt + 1))
    }
    if (
      minimumNonce != null &&
      observedLatest < minimumNonce &&
      observedPending < minimumNonce
    )
      throw new Error("Source RPC nonce did not catch up after confirmation")
    throw new Error("Source account has pending transactions")
  }
  const confirmPendingNonce = async (expected: number) => {
    for (let attempt = 0; attempt < PREFLIGHT_MAX_ATTEMPTS; attempt += 1) {
      try {
        const pending = await dependencies.publicClient.getTransactionCount({
          address: plan.owner,
          blockTag: "pending",
        })
        if (pending === expected) return
        if (pending > expected)
          throw new Error("Pending nonce changed before broadcast")
      } catch (error) {
        if (
          attempt + 1 === PREFLIGHT_MAX_ATTEMPTS ||
          (error instanceof Error &&
            error.message === "Pending nonce changed before broadcast")
        )
          throw error
      }
      if (attempt + 1 < PREFLIGHT_MAX_ATTEMPTS)
        await wait(PREFLIGHT_RETRY_DELAY_MS * (attempt + 1))
    }
    throw new Error("Pending nonce did not catch up before broadcast")
  }
  const send = async (
    kind: "approval" | "route",
    transaction: Transaction,
    remainingSource: bigint,
    sourceDebit = 0n,
    validate?: () => void,
  ) => {
    const pendingNonce = await settledNonce()
    const prepared = await prepare(
      dependencies.publicClient,
      dependencies.walletClient,
      transaction,
      pendingNonce,
      input.feeMode,
      input.opStackFeeBuffer,
    )
    if (
      explicitMaxNativeFee != null &&
      totalNativeFee + prepared.fee > explicitMaxNativeFee
    )
      throw new Error("Execution would exceed the total-native-fee cap")
    const [nativeBalance, sourceBalance] = await Promise.all([
      dependencies.publicClient.getBalance({ address: plan.owner }),
      native(plan.source.token)
        ? Promise.resolve(undefined)
        : balance(dependencies.publicClient, plan.source.token, plan.owner),
    ])
    if (native(plan.source.token)) {
      const floor =
        (input.sourceBalanceFloor ?? 0n) > (input.nativeBalanceFloor ?? 0n)
          ? (input.sourceBalanceFloor ?? 0n)
          : (input.nativeBalanceFloor ?? 0n)
      if (
        nativeBalance <
        floor +
          (remainingSource - sourceDebit) +
          transaction.value +
          prepared.fee
      )
        throw new Error(
          "Native balance would not cover the route value, fee, and floor",
        )
    } else {
      if (
        sourceBalance == null ||
        sourceBalance < remainingSource + (input.sourceBalanceFloor ?? 0n)
      )
        throw new Error("Source-token balance would cross its required floor")
      if (
        nativeBalance <
        transaction.value + prepared.fee + (input.nativeBalanceFloor ?? 0n)
      )
        throw new Error("Native balance would not cover the fee and floor")
    }
    await confirmPendingNonce(pendingNonce)
    if ((await dependencies.walletClient.getChainId()) !== plan.source.chainId)
      throw new Error("Wallet chain does not match the Squid source chain")
    validate?.()
    const transactionHash = (await dependencies.walletClient.sendTransaction({
      ...prepared.request,
      account: dependencies.walletClient.account,
      chain: undefined,
    } as never)) as Hash
    // The broadcast is the commitment point: record the hash and fee here
    // so a revert or receipt failure still reports what went on-chain.
    committed = true
    activeTransactionHash = transactionHash
    activeTransactionKind = kind
    totalNativeFee += prepared.fee
    const receipt = await dependencies.publicClient.waitForTransactionReceipt({
      hash: transactionHash,
    })
    if (receipt.status !== "success") throw new Error("Transaction reverted")
    minimumNonce = pendingNonce + 1
    confirmedBlockNumber = receipt.blockNumber
    return transactionHash
  }

  const executeQuote = async (planned: SquidPriceQuote, index: number) => {
    const remainingSource = plan.quotes
      .slice(index)
      .reduce((total, quote) => total + quote.sourceAmount, 0n)

    if (!native(plan.source.token)) {
      const readAllowance = () =>
        dependencies.publicClient.readContract({
          address: plan.source.token,
          abi: erc20Abi,
          functionName: "allowance",
          args: [plan.owner, input.trustedSpender],
          ...(confirmedBlockNumber == null
            ? {}
            : { blockNumber: confirmedBlockNumber }),
        })
      if (minimumNonce != null) await settledNonce()
      const allowance = await retryRpcRead(readAllowance)
      if (allowance !== planned.sourceAmount) {
        if (allowance > 0n)
          await send(
            "approval",
            {
              to: plan.source.token,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: "approve",
                args: [input.trustedSpender, 0n],
              }),
              value: 0n,
            },
            remainingSource,
          )
        await send(
          "approval",
          {
            to: plan.source.token,
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: "approve",
              args: [input.trustedSpender, planned.sourceAmount],
            }),
            value: 0n,
          },
          remainingSource,
        )
        await settledNonce()
        await retryPreflight(
          async () => {
            if ((await readAllowance()) !== planned.sourceAmount)
              throw new Error(
                "Exact source-token allowance is required after approval",
              )
          },
          () => true,
          wait,
        )
      }
    }
    const before =
      (await retryRpcRead(() =>
        balance(
          dependencies.destinationClient,
          planned.requirement.token,
          planned.requirement.recipient,
        ),
      )) + planned.requirement.amount
    const refreshed = await refresh(planned)
    assertQuote(
      planned,
      refreshed,
      plan.source,
      input.trustedTarget,
      input.trustedSpender,
      totalNativeRouteFee,
      input.maxTotalNativeRouteFee,
      now(),
    )
    const transactionHash = await send(
      "route",
      {
        to: refreshed.target,
        data: refreshed.data,
        value: refreshed.value,
      },
      remainingSource,
      planned.sourceAmount,
      () =>
        assertQuote(
          planned,
          refreshed,
          plan.source,
          input.trustedTarget,
          input.trustedSpender,
          totalNativeRouteFee,
          input.maxTotalNativeRouteFee,
          now(),
        ),
    )
    totalNativeRouteFee += routeNativeFees(refreshed, plan.source)
    let complete = false
    for (let attempt = 0; attempt < input.maxPollAttempts; attempt += 1) {
      // The source transaction is already committed here, so a failed
      // status or balance read only spends a poll attempt; it must never
      // abandon a route that may still complete.
      const [statusResult, balanceResult] = await Promise.allSettled([
        fetchSquidStatus(
          {
            quoteId: refreshed.id,
            transactionHash,
            fromChainId: plan.source.chainId,
            toChainId: refreshed.requirement.chainId,
          },
          dependencies.squid,
        ),
        balance(
          dependencies.destinationClient,
          planned.requirement.token,
          planned.requirement.recipient,
        ),
      ])
      const routeStatus =
        statusResult.status === "fulfilled" ? statusResult.value : "pending"
      if (routeStatus === "failed") throw new Error("Squid route failed")
      if (
        routeStatus === "success" &&
        balanceResult.status === "fulfilled" &&
        balanceResult.value >= before
      ) {
        complete = true
        break
      }
      if (attempt + 1 < input.maxPollAttempts) await wait(input.pollIntervalMs)
    }
    if (!complete)
      throw new Error("Squid route did not complete within the poll limit")
    return transactionHash
  }

  for (let index = 0; index < plan.quotes.length; index += 1) {
    const planned = plan.quotes[index] as SquidPriceQuote
    activeTransactionHash = undefined
    activeTransactionKind = undefined
    try {
      const transactionHash = await executeQuote(planned, index)
      routes.push({ requirementId: planned.requirement.id, transactionHash })
    } catch (error) {
      // Before the first broadcast nothing is committed on-chain, so plain
      // errors stay plain; after it the host needs the committed state to
      // recover.
      if (!committed) throw error
      throw new SquidExecutionError(error, {
        requirementId: planned.requirement.id,
        transactionHash: activeTransactionHash,
        transactionKind: activeTransactionKind,
        completedRoutes: [...routes],
        nativeFee: totalNativeFee,
      })
    }
  }
  return { sourceAmount, nativeFee: totalNativeFee, routes }
}
