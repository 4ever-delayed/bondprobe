// Generates vectors.json for the S2 public check (test keys and a test mint only; no real addresses).
// Run: npx tsx reference/s2-exact-svm/generate.ts  (deterministic; the test fails if the file is stale)
import { writeFileSync } from 'node:fs';
import { ed25519 } from '@noble/curves/ed25519';
import { TOKEN_PROGRAM } from '../../packages/pay-mcp/src/bond-tx.js';
import { SVM_NETWORKS } from '../../packages/pay-mcp/src/svm-payment.js';
import { TOKEN_2022_PROGRAM } from '../../packages/pay-mcp/src/svm-verify.js';
import { buildTx, feePayer, mintK, payTo, testKey, tokenMintBytes, wallet, type Build } from '../../packages/pay-mcp/test/helpers/s2-fixtures.js';

const NET = SVM_NETWORKS[1];
const mint22 = testKey(13);
const req = (o: Record<string, unknown> = {}) => ({ scheme: 'exact', network: NET, asset: mintK.pk, amount: '10000', payTo: payTo.pk, maxTimeoutSeconds: 60, extra: { feePayer: feePayer.pk }, ...o });
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');

/** Mutates the message bytes of a valid transaction and re-signs with the test wallet (so only the mutation differs). */
async function mutate(o: Build, f: (msg: number[]) => number[], sigCount = 2): Promise<string> {
  const raw = [...Buffer.from(await buildTx(o), 'base64')];
  const msg = f(raw.slice(1 + 64 * 2));
  const sig = ed25519.sign(Uint8Array.from(msg), wallet.sk);
  const sigs = sigCount === 2 ? [...new Array(64).fill(0), ...sig] : [...new Array(64).fill(0), ...sig, ...new Array(64 * (sigCount - 2)).fill(0)];
  return b64(Uint8Array.from([sigCount, ...sigs, ...msg]));
}
const keyStart = (v0: boolean) => (v0 ? 1 : 0) + 3 + 1; // version, header, key count

interface Vec { name: string; transaction: string; requirement?: Record<string, unknown>; mintDecimals?: number; mintDataBase64?: string; mintOwner?: string; mintExists?: boolean; mintExecutable?: boolean; asset?: number; expect: string[] }
const vecs: Vec[] = [];
const add = async (name: string, transaction: string | Promise<string>, expect: string[], extra: Partial<Vec> = {}) => vecs.push({ name, transaction: await transaction, expect, ...extra });

await add('ok_v0', buildTx(), []);
await add('ok_legacy', buildTx({ version: 'legacy' }), []);
await add('ok_seller_memo', buildTx({ memo: new TextEncoder().encode('order-42') }), [], { requirement: req({ extra: { feePayer: feePayer.pk, memo: 'order-42' } }) });
await add('ok_memo_256_bytes', buildTx({ memo: new TextEncoder().encode('가'.repeat(85) + 'a') }), [], { requirement: req({ extra: { feePayer: feePayer.pk, memo: '가'.repeat(85) + 'a' } }) });
await add('ok_amount_u64_max', buildTx({ amount: (1n << 64n) - 1n }), [], { requirement: req({ amount: ((1n << 64n) - 1n).toString() }) });
await add('amount_plus_1', buildTx({ amount: 10001n }), ['transfer_amount']);
await add('amount_minus_1', buildTx({ amount: 9999n }), ['transfer_amount']);
await add('decimals', buildTx({ decimals: 9 }), ['transfer_decimals']);
await add('other_dest_owner', buildTx({ dstOwner: testKey(11).pk }), ['account_keys']);
await add('cu_limit_19999', buildTx({ cuLimit: 19999 }), ['compute_unit_limit']);
await add('cu_limit_0', buildTx({ cuLimit: 0 }), ['compute_unit_limit']);
await add('cu_price_0', buildTx({ cuPrice: 0n }), ['compute_unit_price']);
await add('extra_instruction', buildTx({ extraIx: true }), ['instruction_count']);
await add('memo_uppercase_hex', buildTx({ memo: new TextEncoder().encode('0123456789ABCDEF0123456789abcdef') }), ['memo']);
await add('memo_31', buildTx({ memo: new TextEncoder().encode('0123456789abcdef0123456789abcde') }), ['memo']);
await add('memo_32_plus_newline', buildTx({ memo: new TextEncoder().encode('0123456789abcdef0123456789abcdef\n') }), ['memo']);
await add('trailing_byte', buildTx({ trailing: true }), ['tx_trailing_bytes']);
await add('fee_payer_slot_nonzero', buildTx({ feePayerSig: new Uint8Array(64).fill(1) }), ['fee_payer_signature_slot']);
await add('signed_by_other_key', buildTx({ signWith: testKey(12).sk }), ['wallet_signature']);
await add('version_v1', mutate({}, (m) => [0x81, ...m.slice(1)]), ['tx_version']);
await add('lookup_table', mutate({}, (m) => [...m.slice(0, -1), 1, ...new Array(32).fill(3), 0, 0]), ['tx_lookup_tables']);
await add('three_signatures', mutate({}, (m) => m, 3), ['signature_count']);
await add('header_wallet_writable', mutate({}, (m) => [m[0], 2, 0, 4, ...m.slice(4)]), ['header']);
await add('transfer_opcode_3', mutate({}, (m) => {
  // TransferChecked data starts after: version, header(3), keys(1+8*32), blockhash(32), ixCount(1), cu ix(1+1+1+5), cup ix(1+1+1+9), transfer prog(1)+naccts(1)+accts(4)+ndata(1)
  const at = keyStart(true) + 8 * 32 + 32 + 1 + 8 + 12 + 1 + 1 + 4 + 1; const c = [...m]; c[at] = 0x03; return c;
}), ['transfer_opcode']);
await add('swap_source_destination', mutate({}, (m) => {
  const at = keyStart(true) + 8 * 32 + 32 + 1 + 8 + 12 + 1 + 1; const c = [...m]; [c[at], c[at + 2]] = [c[at + 2], c[at]]; return c;
}), ['transfer_source', 'transfer_destination']);
await add('token2022_program_for_token_asset', buildTx({ tokenProgram: TOKEN_2022_PROGRAM }), ['account_keys']);
await add('noncanonical_base64', Promise.resolve((await buildTx()).replace(/=+$/, '')), ['tx_base64']);
await add('mint_decimals_mismatch', buildTx(), ['mint_decimals'], { mintDecimals: 9 });
// Added 12-21 (design §4 list): role overlap, account count, Memo v1, Token-2022 asset, mint state
await add('self_payment_pay_to_is_wallet', buildTx({ dstOwner: wallet.pk }), ['self_payment'], { requirement: req({ payTo: wallet.pk }) });
await add('mint_freeze_option_tag_2', buildTx(), ['mint_coption'], { mintDataBase64: b64((() => { const m = tokenMintBytes(6); m[46] = 2; return m; })()) });
await add('mint_authority_option_tag_2', buildTx(), ['mint_coption'], { mintDataBase64: b64((() => { const m = tokenMintBytes(6); m[0] = 2; return m; })()) });
await add('fee_payer_is_wallet', buildTx(), ['fee_payer_is_wallet'], { requirement: req({ extra: { feePayer: wallet.pk } }) });
await add('transfer_five_accounts', buildTx({ transferAccounts: [2, 4, 3, 1, 0] }), ['transfer_accounts']);
await add('memo_v1_program', buildTx({ memoProgram: 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo' }), ['account_keys']);
await add('ok_token2022_asset', buildTx({ tokenProgram: TOKEN_2022_PROGRAM, mint: mint22.pk }), [], { requirement: req({ asset: mint22.pk }), asset: 1, mintOwner: TOKEN_2022_PROGRAM });
await add('token_program_for_token2022_asset', buildTx({ mint: mint22.pk }), ['account_keys'], { requirement: req({ asset: mint22.pk }), asset: 1, mintOwner: TOKEN_2022_PROGRAM });
await add('mint_owner_wrong', buildTx(), ['mint_owner'], { mintOwner: TOKEN_2022_PROGRAM });
await add('mint_missing', buildTx(), ['mint_missing'], { mintExists: false });
await add('mint_executable', buildTx(), ['mint_executable'], { mintExecutable: true });
await add('mint_uninitialized', buildTx(), ['mint_uninitialized'], { mintDataBase64: b64((() => { const m = tokenMintBytes(6); m[45] = 0; return m; })()) });
// USDC itself has a freeze authority: a set freeze authority is allowed
await add('ok_mint_with_freeze_authority', buildTx(), [], { mintDataBase64: b64((() => { const m = tokenMintBytes(6); m[46] = 1; m.set(new Uint8Array(32).fill(9), 50); return m; })()) });
await add('mint_wrong_length', buildTx(), ['mint_length'], { mintDataBase64: b64(new Uint8Array(83)) });

const out = {
  _note: 'S2 public test vectors for verifyExactSvmPayment. Test keys and a test mint only. Generated by generate.ts; do not edit by hand.',
  network: NET,
  wallet: wallet.pk,
  assetTable: [{ network: NET, mint: mintK.pk, tokenProgram: TOKEN_PROGRAM, decimals: 6, extensions: [] }, { network: NET, mint: mint22.pk, tokenProgram: TOKEN_2022_PROGRAM, decimals: 6, extensions: [] }],
  defaultRequirement: req(),
  resource: { url: 'https://seller.example/api', description: 'test' },
  mint: { owner: TOKEN_PROGRAM, dataBase64: b64(tokenMintBytes(6)) },
  vectors: vecs.map((v) => ({ ...v, ...(v.mintDecimals !== undefined ? { mintDataBase64: b64(tokenMintBytes(v.mintDecimals)) } : {}), mintDecimals: undefined })),
};
const text = JSON.stringify(out, (k, v) => (v === undefined ? undefined : v), 2) + '\n';
if (process.argv[2] === '--print') process.stdout.write(text);
else writeFileSync(new URL('./vectors.json', import.meta.url), text);
