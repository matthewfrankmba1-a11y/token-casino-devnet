// Creates the house wallet (if missing) and tops it up with devnet SOL for fees.
import fs from 'node:fs';
import { Keypair, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { connect, HOUSE_KEY, saveKeypair, loadKeypair } from '../lib/solana.js';

const c = await connect();
let house;
if (fs.existsSync(HOUSE_KEY)) {
  house = loadKeypair(HOUSE_KEY);
  console.log('House wallet:', house.publicKey.toBase58());
} else {
  house = Keypair.generate();
  saveKeypair(HOUSE_KEY, house);
  console.log('Created house wallet:', house.publicKey.toBase58(), `(secret key in ${HOUSE_KEY})`);
}

let sol = (await c.getBalance(house.publicKey)) / LAMPORTS_PER_SOL;
console.log(`Balance: ${sol} devnet SOL`);
if (sol < 0.5) {
  try {
    const sig = await c.requestAirdrop(house.publicKey, 2 * LAMPORTS_PER_SOL);
    const bh = await c.getLatestBlockhash();
    await c.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
    sol = (await c.getBalance(house.publicKey)) / LAMPORTS_PER_SOL;
    console.log(`Airdrop received. Balance: ${sol} devnet SOL`);
  } catch (e) {
    console.log(`\nThe devnet airdrop was refused (${e.message.split('\n')[0]}).`);
    console.log('Get free devnet SOL at https://faucet.solana.com (choose Devnet, 1-2 SOL is plenty)');
    console.log(`for this address, then run "npm run setup" again:\n\n  ${house.publicKey.toBase58()}\n`);
    process.exit(1);
  }
}
console.log('House wallet is ready. Next: npm run create-token');
