import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  addWhatsAppChannel,
  resolveWhatsAppChannel,
  switchDefaultWhatsAppChannel,
  updateWhatsAppChannelRecord,
} from '../channels/whatsappChannels.js';
import {
  getPricingConfig,
  updateAppSettings,
} from '../config/settings.js';
import { SqliteRepository } from '../db/sqlite.js';
import { handleIncomingBotMessage } from '../services/botEngine.js';
import { parseSaleMessageDeterministic } from '../services/parser.js';

async function run() {
  console.log('--- SlipBot MVP + Phase 1 Verification Suite ---');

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

  // 2a. Dynamic app_settings seeded defaults + caching/invalidation
  const initialPricing = await getPricingConfig(db);
  assert.equal(initialPricing.proMonthlyPriceNgn, 3500);
  assert.equal(initialPricing.proModeBMonthlyCap, 50);
  assert.equal(initialPricing.paygStarterPriceNgn, 1000);
  assert.equal(initialPricing.paygStarterCredits, 50);
  assert.equal(initialPricing.paygStarterModeB, 0);
  assert.equal(initialPricing.paygGrowthPriceNgn, 2000);
  assert.equal(initialPricing.paygGrowthCredits, 120);
  assert.equal(initialPricing.paygGrowthModeB, 20);
  assert.equal(initialPricing.paygModeBAddonPriceNgn, 1500);
  assert.equal(initialPricing.paygModeBAddonCredits, 100);

  const updatedPricing = await updateAppSettings(db, { pro_monthly_price_ngn: 4000 });
  assert.equal(updatedPricing.proMonthlyPriceNgn, 4000);
  const cachedPricing = await getPricingConfig(db);
  assert.equal(cachedPricing.proMonthlyPriceNgn, 4000);
  await updateAppSettings(db, { pro_monthly_price_ngn: 3500 });
  console.log('✓ app_settings defaults seeded & cache invalidates on update');

  // 2b. Multi-number WhatsApp channel routing
  const ch1 = await addWhatsAppChannel(db, {
    label: 'Lagos Main',
    phoneNumberId: '100111222',
    displayPhoneNumber: '+234 801 000 0001',
    accessToken: 'EAAG-token-line-one-secret',
  });
  const ch2 = await addWhatsAppChannel(db, {
    label: 'Abuja Line',
    phoneNumberId: '200333444',
    displayPhoneNumber: '+234 802 000 0002',
    accessToken: 'EAAG-token-line-two-secret',
  });
  assert.equal(ch1.isDefault, true);
  assert.equal(ch2.isDefault, false);

  const routeToCh2 = await resolveWhatsAppChannel(db, '200333444');
  assert.equal(routeToCh2?.phoneNumberId, '200333444');
  assert.equal(routeToCh2?.accessToken, 'EAAG-token-line-two-secret');

  await switchDefaultWhatsAppChannel(db, ch2.id);
  const defaultNow = await resolveWhatsAppChannel(db);
  assert.equal(defaultNow?.phoneNumberId, '200333444');

  await updateWhatsAppChannelRecord(db, ch1.id, { isActive: false });
  const fallbackFromInactive = await resolveWhatsAppChannel(db, '100111222');
  assert.equal(fallbackFromInactive?.phoneNumberId, '200333444');
  console.log('✓ whatsapp_channels routing, default switch & inactive fallback work');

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

  // 2c. Free tier PAYG billing: beyond custom free limit (1), blocked with 0 credits
  let biz = (await db.getBusinessByOwnerPhone(owner))!;
  await db.updateBusiness(biz.id, { customMonthlyLimit: 1 });
  r = await send(owner, 'Bola - 1x Hat at 5,000 cash');
  assert.equal(r[0].type, 'text');
  assert.match(r[0].text || '', /UPGRADE/i);
  assert.match(r[0].text || '', /BUY CREDITS|BUY STARTER/i);

  // BUY STARTER -> idempotent payment completion adds 50 receipt credits
  r = await send(owner, 'BUY STARTER');
  const starterRef = (r[0].text || '').match(/SLIP-[A-Z0-9-]+/);
  assert.ok(starterRef);
  const starterPay = await db.getPaymentByReference(starterRef[0]);
  assert.equal(starterPay?.purchaseType, 'payg_starter');
  assert.equal(starterPay?.credits, 50);
  assert.equal(starterPay?.metadata.credits, 50);

  const firstApply = await db.markPaymentSuccess(starterRef[0]);
  const secondApply = await db.markPaymentSuccess(starterRef[0]);
  assert.equal(firstApply?.applied, true);
  assert.equal(secondApply?.applied, false);
  assert.equal(secondApply?.business.receiptCreditsBalance, 50);

  // Issuing receipt beyond Free limit spends 1 credit & removes watermark!
  r = await send(owner, 'Bola - 1x Hat at 5,000 cash');
  assert.equal(r[0].type, 'image');
  assert.equal(r[0].receipt?.showWatermark, false);
  biz = (await db.getBusinessByOwnerPhone(owner))!;
  assert.equal(biz.receiptCreditsBalance, 49);
  console.log('✓ Free tier PAYG credit pack (BUY STARTER) grants credits idempotently & removes watermark');

  // BUY GROWTH & BUY MODEB metadata check
  r = await send(owner, 'BUY GROWTH');
  const growthRef = (r[0].text || '').match(/SLIP-[A-Z0-9-]+/);
  assert.ok(growthRef);
  const growthRes = await db.markPaymentSuccess(growthRef[0]);
  assert.equal(growthRes?.business.receiptCreditsBalance, 169); // 49 + 120
  assert.equal(growthRes?.business.modeBCreditsBalance, 20);

  r = await send(owner, 'BUY MODEB');
  const modeBRef = (r[0].text || '').match(/SLIP-[A-Z0-9-]+/);
  assert.ok(modeBRef);
  const modeBRes = await db.markPaymentSuccess(modeBRef[0]);
  assert.equal(modeBRes?.business.modeBCreditsBalance, 120); // 20 + 100
  console.log('✓ BUY GROWTH & BUY MODEB credit packs applied accurately');

  // UPGRADE -> mark paid -> Pro unlocked -> watermark removed!
  r = await send(owner, 'UPGRADE');
  assert.match(r[0].text || '', /₦3,500/);
  assert.match(r[0].text || '', /checkout\/SLIP-/);
  const refMatch = (r[0].text || '').match(/SLIP-[A-Z0-9-]+/);
  assert.ok(refMatch);
  await db.markPaymentSuccess(refMatch[0]);

  await db.updateBusiness(biz.id, { customMonthlyLimit: null });
  r = await send(
    owner,
    'Chidi Eze bought 1x Leather Boots at 85k, delivery 4,000, discount 5,000. Card paid.'
  );
  assert.equal(r[0].type, 'image');
  assert.equal(r[0].receipt?.receiptNumber, 'RCP-0003');
  assert.equal(r[0].receipt?.total, 84000);
  assert.equal(r[0].receipt?.showWatermark, false);
  fs.writeFileSync(path.join(tmpDir, 'sample-naira-pro.png'), r[0].imageBuffer!);
  console.log(`✓ Upgraded to Pro -> watermark REMOVED (${Math.round(r[0].imageBuffer!.length / 1024)} KB)`);

  // 2d. Mode B consumption order: Pro cap -> mode_b_credits_balance -> Mode A fallback
  await db.updateBusiness(biz.id, {
    modeBEnabled: true,
    modeBUsedThisMonth: 49, // 1 left in Pro monthly cap (50)
    modeBCreditsBalance: 1, // 1 PAYG Mode B credit
  });

  // 1st Mode B send consumes Pro cap (49 -> 50)
  r = await send(owner, 'Sold 1x Bag - 15,000 to Amaka. Customer phone 08031234567. Transfer paid.');
  assert.equal(r[0].receipt?.deliveryMode, 'mode_b');
  biz = (await db.getBusinessByOwnerPhone(owner))!;
  assert.equal(biz.modeBUsedThisMonth, 50);
  assert.equal(biz.modeBCreditsBalance, 1);

  // 2nd Mode B send consumes PAYG credit (1 -> 0)
  r = await send(owner, 'Sold 1x Belt - 8,000 to Amaka. Customer phone 08031234567. Transfer paid.');
  assert.equal(r[0].receipt?.deliveryMode, 'mode_b');
  biz = (await db.getBusinessByOwnerPhone(owner))!;
  assert.equal(biz.modeBUsedThisMonth, 50);
  assert.equal(biz.modeBCreditsBalance, 0);

  // 3rd Mode B send falls back to Mode A with BUY MODEB notice
  r = await send(owner, 'Sold 1x Wallet - 6,000 to Amaka. Customer phone 08031234567. Transfer paid.');
  assert.equal(r[0].receipt?.deliveryMode, 'mode_a');
  assert.equal(r[0].customerDelivery?.status, 'fallback_mode_a');
  assert.match(r[0].caption || '', /BUY MODEB/i);
  console.log('✓ Mode B cap -> credit balance -> automatic Mode A fallback verified');

  // Staff allowed on Pro plan
  r = await send(owner, 'ADD STAFF 08035556666 Tunde');
  assert.match(r[0].text || '', /Added/i);
  r = await send('2348035556666', 'Walkin - 1x Cap at 7,500 cash');
  assert.equal(r[0].type, 'image');
  console.log('✓ Staff account issued receipt under owner business');

  // 2e. Owner Number Migration preserves profile, credits, and receipt history
  const migratedOwner = '2348099998888';
  const beforeReceipts = await db.listReceiptsByBusiness(biz.id);
  const migrated = await db.migrateOwnerPhone(biz.id, migratedOwner);
  assert.equal(migrated.ownerPhone, migratedOwner);
  assert.equal(migrated.receiptCreditsBalance, biz.receiptCreditsBalance);
  const afterReceipts = await db.listReceiptsByBusiness(migrated.id);
  assert.equal(afterReceipts.length, beforeReceipts.length);

  r = await send(migratedOwner, 'PLAN');
  assert.match(r[0].text || '', /Ada Kicks Test/i);
  console.log('✓ Owner phone migration preserves business profile, credits, and receipt history');

  // Custom currency override (GBP £)
  await db.updateBusiness(biz.id, {
    currencyCode: 'GBP',
    currencySymbol: '£',
    accentColor: '#9A3412',
    receiptPrefix: 'LDN',
    name: 'Kemi London Studio',
  });
  r = await send(migratedOwner, 'Sarah bought 1x Silk Scarf at 45, 2x Linen Tote at 32. Shipping 6. Card.');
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
