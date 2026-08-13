import {
  hasUsdcTrustline,
  horizonAccount,
  isPositiveStellarAmount,
  loadStellarDependencies,
  submitClassicTransaction,
} from "./stellar-testnet.ts";

const usage = (): never => {
  throw new Error("Usage: AETHER_FUNDER_SECRET=... node --experimental-strip-types e2e/fund-client.ts --to G... [--amount 1]");
};

const parseArgs = (): { to: string; amount: string } => {
  const args = process.argv.slice(2);
  let to: string | undefined;
  let amount = "1";
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--to") to = args[++index];
    else if (flag === "--amount") amount = args[++index] ?? "";
    else usage();
  }
  if (!to || !isPositiveStellarAmount(amount)) usage();
  return { to, amount };
};

const main = async (): Promise<void> => {
  const secret = process.env.AETHER_FUNDER_SECRET;
  if (!secret) throw new Error("AETHER_FUNDER_SECRET is required");
  const { to, amount } = parseArgs();
  const { kit, stellar } = await loadStellarDependencies();
  if (!stellar.StrKey.isValidEd25519PublicKey(to)) {
    throw new Error("--to must be a valid Stellar G address");
  }
  const network = kit.NETWORKS.testnet;
  const funder = stellar.Keypair.fromSecret(secret);
  const destination = await horizonAccount(network.horizonUrl, to);
  if (!destination) throw new Error("destination account is not funded on Stellar testnet");
  if (!hasUsdcTrustline(destination, network)) {
    throw new Error("destination account has no USDC trustline");
  }

  const source = await horizonAccount(network.horizonUrl, funder.publicKey());
  if (!source) throw new Error("funder account is not funded on Stellar testnet");
  const transaction = new stellar.TransactionBuilder(
    new stellar.Account(source.account_id, source.sequence),
    { fee: stellar.BASE_FEE, networkPassphrase: network.networkPassphrase },
  )
    .addOperation(
      stellar.Operation.payment({
        destination: to,
        asset: new stellar.Asset("USDC", network.usdcIssuer),
        amount,
      }),
    )
    .setTimeout(60)
    .build();
  transaction.sign(funder);
  const hash = await submitClassicTransaction(transaction, network.horizonUrl);
  console.log(hash);
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
