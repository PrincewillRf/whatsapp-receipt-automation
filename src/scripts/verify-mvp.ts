import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SqliteRepository } from '../db/sqlite.js';
import { handleIncomingBotMessage } from '../services/botEngine.js';
import { parseSaleMessageDeterministic } from '../services/parser.js';

async function run() {
  console.log('--- SlipBot MVP Verification Suite ---');

  // 1. Parser Tests
  const p1 = parseSaleMessageDeterministic(
    'Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed.'
  );
  assert.equal(p1.customerName, 'Ada Obi');
  assert.equal(p1.items.length, 2);
  assert.equal(p1.items[0].quantity, 2);
  assert.equal(p1.items[0].unitPrice, 25000);
  assert.equal(p1.items[0].lineTotal, 50000);
  assert.equal(p1.items[1].lineTotal, 3000);
  assert.equal(p1.paymentMethod, 'Bank Transfer');
  assert.equal(p1.confidence, 'high');
  console.log('✓ Parser Test 1 (classic Nigerian WhatsApp sentence)');

  const p2 = parseSaleMessageDeterministic(
    'Tunde - 2 sneakers @ 25k, 1 socks 3k, delivery 2500, discount 1000, cash'
  );
  assert.equal(p2.customerName, 'Tunde');
  assert.equal(p2.items.length, 2);
  assert.equal(p2.items[0].unitPrice, 25000);
  assert.equal(p2.deliveryFee, 2500);
  assert.equal(p2.discount, 1000);
  assert.equal(p2.paymentMethod, 'Cash');
  console.log('✓ Parser Test 2 (shorthand k + delivery + discount + cash)');

  const p3 = parseSaleMessageDeterministic('Paid! Ada bought Sneakers');
  assert.equal(p3.items.length, 0);
  assert.equal(p3.confidence, 'low');
  console.log('✓ Parser Test 3 (missing price triggers safe prompt)');

  const p4 = parseSaleMessageDeterministic(
    'Sold 1x iPhone 15 Pro - ₦1,450,000 to Chidi Eze. Customer phone 08031234567. POS paid.'
  );
  assert.equal(p4.customerName, 'Chidi Eze');
  assert.equal(p4.customerPhone, '2348031234567');
  assert.equal(p4.items[0].unitPrice, 1450000);
  assert.equal(p4.paymentMethod, 'POS');
  console.log('✓ Parser Test 4 (customer phone + high-value Naira + POS)');

  // 2. End-to-End Multi-Tenant Bot Flow on Isolated Test DB
  const tmpDir = path.resolve(process.cwd(), 'data/verify');
  fs.mkdirSync(tmpDir, { recursive: true });
  const testDbPath = path.join(tmpDir, 'test.db');
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  const db = new SqliteRepository(testDbPath);
  await db.init();

  const owner = '2348030001111';
  const send = async (phone: string, text: string) =>
    handleIncomingBotMessage(db, { senderPhone: phone, text, channel: 'simulator' });

  // Onboarding
  let r = await send(owner, 'START');
  assert.match(r[0].text || '', /Business Name/i);
  r = await send(owner, 'Ada Kicks Test');
  assert.match(r[0].text || '', /Step 2/i);
  r = await send(owner, '0803 000 1111 | 12 Lekki Phase 1, Lagos');
  assert.match(r[0].text || '', /logo/i);
  r = await send(owner, 'SKIP');
  assert.match(r[0].text || '', /currency/i);
  r = await send(owner, 'OK');
  assert.match(r[0].text || '', /Footer Note/i);
  r = await send(owner, 'No refunds after 48 hrs. Thank you!');
  assert.match(r[0].text || '', /ready/i);
  console.log('✓ Onboarding flow completed (defaults to ₦ NGN)');

  // Free plan receipt (with watermark!)
  r = await send(
    owner,
    'Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed.'
  );
  assert.equal(r[0].type, 'image');
  assert.equal(r[0].receipt?.receiptNumber, 'RCP-0001');
  assert.equal(r[0].receipt?.total, 53000);
  assert.equal(r[0].receipt?.showWatermark, true);
  assert.ok(r[0].imageBuffer && r[0].imageBuffer.length > 10000);
  fs.writeFileSync(path.join(tmpDir, 'sample-naira-free.png'), r[0].imageBuffer);
  console.log(`✓ Rendered Free Naira PNG receipt (${Math.round(r[0].imageBuffer.length / 1024)} KB, watermark ON)`);

  // FIND & TODAY
  r = await send(owner, 'TODAY');
  assert.match(r[0].text || '', /₦53,000/);
  r = await send(owner, 'FIND RCP-0001');
  assert.equal(r[0].type, 'image');
  console.log('✓ TODAY summary and FIND RCP-0001 work');

  // Staff blocked on Free plan
  r = await send(owner, 'ADD STAFF 08035556666');
  assert.match(r[0].text || '', /Pro/i);

  // UPGRADE -> mark paid -> Pro unlocked -> watermark removed!
  r = await send(owner, 'UPGRADE');
  assert.match(r[0].text || '', /checkout\/SLIP-/);
  const refMatch = (r[0].text || '').match(/SLIP-[A-Z0-9-]+/);
  assert.ok(refMatch);
  await db.markPaymentSuccess(refMatch[0]);

  r = await send(
    owner,
    'Chidi Eze bought 1x Leather Boots at 85k, delivery 4,000, discount 5,000. Card paid.'
  );
  assert.equal(r[0].type, 'image');
  assert.equal(r[0].receipt?.receiptNumber, 'RCP-0002');
  assert.equal(r[0].receipt?.total, 84000);
  assert.equal(r[0].receipt?.showWatermark, false);
  fs.writeFileSync(path.join(tmpDir, 'sample-naira-pro.png'), r[0].imageBuffer!);
  console.log(`✓ Upgraded to Pro -> watermark REMOVED (${Math.round(r[0].imageBuffer!.length / 1024)} KB)`);

  // Staff allowed on Pro plan
  r = await send(owner, 'ADD STAFF 08035556666 Tunde');
  assert.match(r[0].text || '', /Added/i);
  r = await send('2348035556666', 'Walkin - 1x Cap at 7,500 cash');
  assert.equal(r[0].type, 'image');
  assert.equal(r[0].receipt?.receiptNumber, 'RCP-0003');
  console.log('✓ Staff account issued receipt RCP-0003 under owner business');

  // Custom currency override (GBP £)
  const biz = (await db.getBusinessByOwnerPhone(owner))!;
  await db.updateBusiness(biz.id, {
    currencyCode: 'GBP',
    currencySymbol: '£',
    accentColor: '#9A3412',
    receiptPrefix: 'LDN',
    name: 'Kemi London Studio',
  });
  r = await send(owner, 'Sarah bought 1x Silk Scarf at 45, 2x Linen Tote at 32. Shipping 6. Card.');
  assert.equal(r[0].type, 'image');
  assert.equal(r[0].receipt?.currencySymbol, '£');
  assert.equal(r[0].receipt?.total, 115);
  fs.writeFileSync(path.join(tmpDir, 'sample-gbp-custom.png'), r[0].imageBuffer!);
  console.log(`✓ Custom GBP £ receipt rendered (${Math.round(r[0].imageBuffer!.length / 1024)} KB)`);

  await db.close();
  console.log('--- ALL CHECKS PASSED ---');
}

run().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
