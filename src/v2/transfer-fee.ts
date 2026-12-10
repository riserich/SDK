// Token-2022 transfer fee of a collateral mint — exact mirror of the program's
// `tok::EpochFee` (spl-token-2022 `TransferFeeConfig::get_epoch_fee`,
// `TransferFee::calculate_fee` / `calculate_inverse_fee`), same as the Rise
// backend (src/utils/transfer-fee.ts) and rise-jupiter-amm-sdk
// (src/transfer_fee.rs).
//
// A transfer of `amount` withholds fee(amount) at the destination, which
// receives `amount - fee`. The fee of an epoch is the mint's newer transfer fee
// once `epoch >= newer.epoch`, else the older one; fee = min(ceil(amount·bps /
// 10_000), maximum_fee), 0 when bps or amount is 0. SPL Token mints, wSOL and
// Token-2022 mints without the extension have no fee (`NO_TRANSFER_FEE`): every
// quote is then bit-identical to before.
//
// Only launch markets (market_kind 1) can use a fee collateral; the program
// refuses one on a classic curve market (CollateralExtensionNotAllowed).
//
// Pure module: no network. `RiseProSDK.getMarket` / `getRaydiumPool` read the
// mint and the epoch (only while a scheduled fee is not yet in force).
import { AccountInfo, PublicKey } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  calculateFee,
  getEpochFee,
  getTransferFeeConfig,
  unpackMint,
  TransferFee,
  TransferFeeConfig,
} from "@solana/spl-token";

export type { TransferFee, TransferFeeConfig };

const ONE_IN_BASIS_POINTS = 10_000n;

/** The mint's `TransferFeeConfig`, or null (SPL Token mint, wSOL, Token-2022
 *  mint without the extension). `info` is the mint account as read. */
export function parseTransferFeeConfig(
  mint: PublicKey,
  info: AccountInfo<Buffer> | null,
): TransferFeeConfig | null {
  if (!info || !info.owner.equals(TOKEN_2022_PROGRAM_ID)) return null;
  return getTransferFeeConfig(unpackMint(mint, info, TOKEN_2022_PROGRAM_ID));
}

/** The transfer fee in force at `epoch`: the newer one once its epoch is
 *  reached, else the older one. */
export function epochTransferFee(cfg: TransferFeeConfig, epoch: bigint): TransferFee {
  return getEpochFee(cfg, epoch);
}

/** Transfer fee withheld on a transfer of `amount` (raw units) in `epoch`. */
export function transferFeeAt(cfg: TransferFeeConfig | null, epoch: bigint, amount: bigint): bigint {
  if (!cfg || amount <= 0n) return 0n;
  return calculateFee(getEpochFee(cfg, epoch), amount);
}

/** spl-token-2022 `TransferFee::calculate_pre_fee_amount`: the smallest amount
 *  to send so that `received` arrives. */
export function preFeeAmount(fee: TransferFee, received: bigint): bigint {
  const bps = BigInt(fee.transferFeeBasisPoints);
  const maximumFee = BigInt(fee.maximumFee);
  if (bps === 0n) return received;
  if (received === 0n) return 0n;
  if (bps === ONE_IN_BASIS_POINTS) return received + maximumFee;
  const numerator = received * ONE_IN_BASIS_POINTS;
  const denominator = ONE_IN_BASIS_POINTS - bps;
  const raw = (numerator + denominator - 1n) / denominator;
  return raw - received >= maximumFee ? received + maximumFee : raw;
}

/** spl-token-2022 `calculate_inverse_epoch_fee`: the fee to add to a transfer
 *  so that the destination receives `received` (= fee(pre_fee_amount)). */
export function inverseTransferFeeAt(cfg: TransferFeeConfig | null, epoch: bigint, received: bigint): bigint {
  if (!cfg) return 0n;
  const fee = getEpochFee(cfg, epoch);
  return calculateFee(fee, preFeeAmount(fee, received));
}

/** A collateral's transfer fee frozen at one epoch: what every quote takes. */
export interface CollateralTransferFee {
  /** Fee withheld on a transfer of `amount`. */
  fee(amount: bigint): bigint;
  /** Fee to add so that `received` arrives. */
  inverse(received: bigint): bigint;
  /** The fee in force at `epoch` (null: the mint has no transfer fee). */
  active: TransferFee | null;
  epoch: bigint | null;
}

export const NO_TRANSFER_FEE: CollateralTransferFee = {
  fee: () => 0n,
  inverse: () => 0n,
  active: null,
  epoch: null,
};

/** The fee of `cfg` frozen at `epoch` (NO_TRANSFER_FEE when `cfg` is null). */
export function transferFeeQuoter(cfg: TransferFeeConfig | null, epoch: bigint): CollateralTransferFee {
  if (!cfg) return NO_TRANSFER_FEE;
  return {
    fee: (amount) => transferFeeAt(cfg, epoch, amount),
    inverse: (received) => inverseTransferFeeAt(cfg, epoch, received),
    active: getEpochFee(cfg, epoch),
    epoch,
  };
}

/** True when `q` charges a fee (a non-zero rate in force). */
export const chargesTransferFee = (q: CollateralTransferFee | null | undefined): boolean =>
  !!q?.active && Number(q.active.transferFeeBasisPoints) > 0 && BigInt(q.active.maximumFee) > 0n;

/** True when pricing a transfer made now needs the cluster's epoch: the older
 *  and newer fees differ and the newer one is not known to be in force yet
 *  (`knownEpoch`, any epoch already seen: epochs only go up). Otherwise any
 *  epoch ≥ newer.epoch gives the fee, without an RPC call. */
export function transferFeeNeedsEpoch(cfg: TransferFeeConfig, knownEpoch: bigint = 0n): boolean {
  const { olderTransferFee: o, newerTransferFee: n } = cfg;
  if (knownEpoch >= n.epoch) return false;
  return !(o.transferFeeBasisPoints === n.transferFeeBasisPoints && BigInt(o.maximumFee) === BigInt(n.maximumFee));
}
