import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  addWhatsAppChannel,
  resolveWhatsAppChannel,
  switchDefaultWhatsAppChannel,
  updateWhatsAppChannelRecord,
} from '../channels/whatsappChannels.js';
import {
  getPublicVerifyTokenUrl,
  maskCustomerName,
  parseBankDetailsInput,
  renderNotFoundHtml,
  renderVerificationHtml,
} from '../commerce/index.js';
import {
  getPricingConfig,
  updateAppSettings,
} from '../config/settings.js';
import { SqliteRepository } from '../db/sqlite.js';
import {
  completeCheckoutPayment,
  createBillingCheckout,
  paystackChargeMatches,
  verifyPaystackSignature,
} from '../services/billing.js';
import { parseWhatsAppWebhookPayload } from '../routes/webhooks.js';
import { handleIncomingBotMessage } from '../services/botEngine.js';
import { normalizePhone } from '../utils/phone.js';
import { Resvg } from '@resvg/resvg-js';
import { matchTemplateProfile } from '../services/mappedTemplateRenderer.js';
import { getRenderConcurrencyStats, renderReceiptPng } from '../services/receiptRenderer.js';
import { MAX_SIGNATURE_BYTES, MAX_SIGNATURE_WIDTH, processSignatureImage } from '../services/templateImage.js';
import { verifyWhatsAppSignature } from '../services/whatsapp.js';
import {
  currentLagosMonthKey,
  startOfMonthLagosIso,
  startOfTodayLagosIso,
  startOfWeekLagosIso,
} from '../utils/time.js';
import {
  computePaymentBreakdown,
  parseNumberToken,
  parseSaleMessage,
  parseSaleMessageDeterministic,
  UNPARSEABLE_SALE_HINT,
} from '../parser/index.js';

async function run() {
  console.log('--- SlipBot MVP + Phase 1 + Phase 2 Verification Suite ---');

  // 1. Parser Tests (Phase 1 baseline updated for Phase 2 normalization)
  const p1 = parseSaleMessageDeterministic(
    'Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed.'
  );
  assert.equal(p1.customerName, 'Ada Obi');
  assert.equal(p1.items.length, 2);
  assert.equal(p1.items[0].quantity, 2);
  assert.equal(p1.items[0].unitPrice, 25000);
  assert.equal(p1.items[0].lineTotal, 50000);
  assert.equal(p1.items[1].lineTotal, 3000);
  assert.equal(p1.paymentMethod, 'Transfer');
  assert.equal(p1.confidence, 'high');
  console.log('✓ Parser Test 1 (classic Nigerian WhatsApp sentence)');

  const p2 = parseSaleMessageDeterministic(
    'Tunde - 2 sneakers @ 25k, 1 socks 3k, delivery 2500, discount 1000, cash'
  );
  assert.equal(p2.customerName, 'Tunde');
  assert.equal(p2.items.length, 3); // 2 sneakers + 1 socks + 1x Delivery auto-item
  assert.equal(p2.items[0].unitPrice, 25000);
  assert.equal(p2.items[2].name, 'Delivery');
  assert.equal(p2.items[2].quantity, 1);
  assert.equal(p2.items[2].lineTotal, 2500);
  assert.equal(p2.deliveryFee, 0);
  assert.equal(p2.discount, 1000);
  assert.equal(p2.paymentMethod, 'Cash');
  console.log('✓ Parser Test 2 (shorthand k + delivery auto-item + discount + cash)');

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

  // 1b. Phase 2 Nigerian Shorthand, Fintech Channels, Delivery Auto-Items, Part-Payment & Multi-line Paste
  assert.equal(parseNumberToken('25k'), 25000);
  assert.equal(parseNumberToken('3.5k'), 3500);
  assert.equal(parseNumberToken('1.2m'), 1200000);
  assert.equal(parseNumberToken('₦1,450,000'), 1450000);
  console.log('✓ Parser Test 5 (k/m suffix shorthand: 25k, 3.5k, 1.2m)');

  const pUnit = parseSaleMessageDeterministic('2x sneakers at 25k each');
  assert.equal(pUnit.items[0].quantity, 2);
  assert.equal(pUnit.items[0].unitPrice, 25000);
  assert.equal(pUnit.items[0].lineTotal, 50000);

  const pAt = parseSaleMessageDeterministic('2 sneakers @ 25k');
  assert.equal(pAt.items[0].quantity, 2);
  assert.equal(pAt.items[0].unitPrice, 25000);
  assert.equal(pAt.items[0].lineTotal, 50000);

  const pTotal = parseSaleMessageDeterministic('2 sneakers 50k total');
  assert.equal(pTotal.items[0].quantity, 2);
  assert.equal(pTotal.items[0].unitPrice, 25000);
  assert.equal(pTotal.items[0].lineTotal, 50000);

  const pFor = parseSaleMessageDeterministic('2 sneakers for 50k');
  assert.equal(pFor.items[0].quantity, 2);
  assert.equal(pFor.items[0].unitPrice, 25000);
  assert.equal(pFor.items[0].lineTotal, 50000);
  console.log('✓ Parser Test 6 (unit vs. total pricing rules)');

  assert.equal(parseSaleMessageDeterministic('1x Bag 20k via opay').paymentMethod, 'OPay');
  assert.equal(parseSaleMessageDeterministic('1x Bag 20k palmpay').paymentMethod, 'PalmPay');
  assert.equal(parseSaleMessageDeterministic('1x Bag 20k moniepoint').paymentMethod, 'Moniepoint');
  assert.equal(parseSaleMessageDeterministic('1x Bag 20k kuda').paymentMethod, 'Kuda');
  assert.equal(parseSaleMessageDeterministic('1x Bag 20k usdt').paymentMethod, 'USDT');
  assert.equal(parseSaleMessageDeterministic('1x Bag 20k paid').paymentMethod, 'Transfer');
  console.log('✓ Parser Test 7 (Nigerian fintech payment channels + default Transfer)');

  const pLog = parseSaleMessageDeterministic(
    '1x Wig 40k, delivery 3500, waybill 4k, dispatch 2k, rider 1.5k, gig 4.5k, park 2k'
  );
  assert.equal(pLog.items.length, 7);
  assert.equal(pLog.deliveryFee, 0);
  const logSubtotal = pLog.items.reduce((sum, i) => sum + i.lineTotal, 0);
  assert.equal(logSubtotal, 40000 + 3500 + 4000 + 2000 + 1500 + 4500 + 2000);
  console.log('✓ Parser Test 8 (logistics auto-items: delivery, waybill, dispatch, rider, gig, park)');

  const pDep = parseSaleMessageDeterministic('Sold 1x Bag - 80k, deposit 50k, bal 30k via Moniepoint');
  assert.equal(pDep.items[0].lineTotal, 80000);
  assert.equal(pDep.paymentMethod, 'Moniepoint');
  const bDep = computePaymentBreakdown(80000, pDep);
  assert.equal(bDep.amountPaid, 50000);
  assert.equal(bDep.balanceDue, 30000);
  assert.equal(bDep.paymentStatus, 'PART_PAID');

  const pPart = parseSaleMessageDeterministic('1x Laptop 1.2m, part payment 500k, remaining 700k, OPay');
  assert.equal(pPart.items[0].lineTotal, 1200000);
  assert.equal(pPart.paymentMethod, 'OPay');
  const bPart = computePaymentBreakdown(1200000, pPart);
  assert.equal(bPart.amountPaid, 500000);
  assert.equal(bPart.balanceDue, 700000);
  assert.equal(bPart.paymentStatus, 'PART_PAID');

  const pPaidAmt = parseSaleMessageDeterministic('2 sneakers @ 25k, paid 30k, balance 20k');
  const bPaidAmt = computePaymentBreakdown(50000, pPaidAmt);
  assert.equal(bPaidAmt.amountPaid, 30000);
  assert.equal(bPaidAmt.balanceDue, 20000);
  assert.equal(bPaidAmt.paymentStatus, 'PART_PAID');
  console.log('✓ Parser Test 9 (deposit, part payment, paid, balance/bal/remaining tracking)');

  const pMulti = parseSaleMessageDeterministic(
    [
      'Name: Ada Obi',
      'Phone: +234 803 123 4567',
      'Order:',
      'Item: 2x Sneakers at 25k each',
      'Item: 1x Socks 3.5k',
      'Delivery: 3500',
      'Total: 57,000',
      'OPay',
      'Deposit: 30k',
    ].join('\n')
  );
  assert.equal(pMulti.customerName, 'Ada Obi');
  assert.equal(pMulti.customerPhone, '2348031234567');
  assert.equal(pMulti.items.length, 3);
  assert.equal(pMulti.paymentMethod, 'OPay');
  assert.equal(pMulti.confidence, 'high');
  const multiTotal = pMulti.items.reduce((s, i) => s + i.lineTotal, 0);
  assert.equal(multiTotal, 57000);
  const bMulti = computePaymentBreakdown(multiTotal, pMulti);
  assert.equal(bMulti.amountPaid, 30000);
  assert.equal(bMulti.balanceDue, 27000);
  assert.equal(bMulti.paymentStatus, 'PART_PAID');
  assert.equal(parseSaleMessageDeterministic('Customer: Emeka\nPhone: 2348031234567\n1x Cap 5k').customerPhone, '2348031234567');
  console.log('✓ Parser Test 10 (multi-line pasted order labels + NG phone normalization)');

  // Zero-OpenAI check: ensure parseSaleMessage never calls fetch when OPENAI_API_KEY is unset
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error('fetch should not be called when OPENAI_API_KEY is unset');
  }) as typeof fetch;
  try {
    const res = await parseSaleMessage('Paid! Ada bought Sneakers');
    assert.equal(res.items.length, 0);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(UNPARSEABLE_SALE_HINT.split('\n').length, 2);
  console.log('✓ Parser Test 11 (zero-OpenAI deterministic fallback + 2-line hint)');

  // Parser Test 12: comma-less merged items, trailing channel filler, and
  // inline/trailing customer names (the exact user-reported failures).
  const merged = parseSaleMessageDeterministic(
    '2x Sneakers @ 2k each 1x Socks 1.9k,Game console 78k Transfer confirmed., name -Emeka'
  );
  assert.equal(merged.customerName, 'Emeka');
  const mergedNames = merged.items.map((i) => i.name.toLowerCase());
  assert.ok(mergedNames.some((n) => n.includes('sneakers')), 'Sneakers split out');
  assert.ok(mergedNames.some((n) => n.includes('socks')), 'Socks split out');
  assert.ok(mergedNames.some((n) => n.includes('game console')), 'Game console parsed despite trailing Transfer');
  const mergedSneakers = merged.items.find((i) => /sneakers/i.test(i.name))!;
  assert.equal(mergedSneakers.quantity, 2);
  assert.equal(mergedSneakers.lineTotal, 4000);
  const mergedConsole = merged.items.find((i) => /game console/i.test(i.name))!;
  assert.equal(mergedConsole.lineTotal, 78000);
  assert.equal(
    merged.items.reduce((s, i) => s + i.lineTotal, 0),
    83900
  );

  const trailingName = parseSaleMessageDeterministic(
    '2x Sneakers @ 2k each 1x Socks 1.9k,Game console 78k Transfer confirmed.,Emeka'
  );
  assert.equal(trailingName.customerName, 'Emeka');

  const henry = parseSaleMessageDeterministic(
    'Henry Bought 2x Sneakers @ 2k each 1x Socks 1.9k,Game console 78k Transfer opay confirmed.,'
  );
  assert.equal(henry.customerName, 'Henry');
  assert.ok(henry.items.some((i) => /game console/i.test(i.name)));
  console.log('✓ Parser Test 12 (merged items, channel filler, inline/trailing names)');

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
  assert.match(r[0].text || '', /Bank/i);
  r = await send(owner, 'SKIP');
  assert.match(r[0].text || '', /Almost done! Add your receipt signature/i);
  r = await send(owner, 'SKIP');
  assert.match(r[0].text || '', /ready/i);
  console.log('✓ Onboarding flow completed (defaults to ₦ NGN + optional bank & signature steps)');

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
    modeBPeriod: currentLagosMonthKey(), // pin to current WAT month so lazy reset does not zero it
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

  r = await send(migratedOwner, 'Paid! Ada bought Sneakers');
  assert.equal(r[0].type, 'text');
  assert.equal((r[0].text || '').split('\n').length, 2);
  console.log('✓ Bot returns friendly 2-line hint for unparseable sale');

  // Part-payment receipt stored in SQLite and rendered with PART PAYMENT amber badge
  r = await send(
    migratedOwner,
    [
      'Customer: Kemi Ade',
      'Phone: 0803 777 8888',
      'Order:',
      '2x Heels @ 25k',
      'Waybill: 4k',
      'Moniepoint',
      'Deposit: 30k',
    ].join('\n')
  );
  assert.equal(r[0].type, 'image');
  assert.equal(r[0].receipt?.total, 54000);
  assert.equal(r[0].receipt?.amountPaid, 30000);
  assert.equal(r[0].receipt?.balanceDue, 24000);
  assert.equal(r[0].receipt?.paymentStatus, 'PART_PAID');
  const storedPart = await db.getReceiptById(r[0].receipt!.id);
  assert.equal(storedPart?.amountPaid, 30000);
  assert.equal(storedPart?.balanceDue, 24000);
  assert.equal(storedPart?.paymentStatus, 'PART_PAID');
  assert.equal(storedPart?.paymentMethod, 'Moniepoint');
  assert.equal(storedPart?.customerPhone, '2348037778888');
  assert.match(r[0].caption || '', /PART PAYMENT/i);
  assert.ok(r[0].imageBuffer && r[0].imageBuffer.length > 10000);
  fs.writeFileSync(path.join(tmpDir, 'sample-part-payment.png'), r[0].imageBuffer!);
  console.log(`✓ Part-payment receipt saved & rendered (${Math.round(r[0].imageBuffer!.length / 1024)} KB)`);

  // 3. Phase 3 Commerce: SET BANK, INVOICE -> PAID <CODE>, WAYBILL, and /v/:receiptCode
  assert.equal(parseBankDetailsInput('GTBank | 12345 | Ada Kicks').ok, false);
  assert.equal(parseBankDetailsInput('GTBank | 0123456789 | Ada Kicks').ok, true);

  r = await send(migratedOwner, 'SET BANK GTBank | 12345 | Ada Kicks');
  assert.match(r[0].text || '', /10 digits/i);

  r = await send(migratedOwner, 'SET BANK GTBank | 0123456789 | Ada Kicks Lagos');
  assert.match(r[0].text || '', /Bank details saved/i);
  assert.match(r[0].text || '', /0123456789/);
  biz = (await db.getBusinessById(biz.id))!;
  assert.equal(biz.bankName, 'GTBank');
  assert.equal(biz.accountNumber, '0123456789');
  assert.equal(biz.accountName, 'Ada Kicks Lagos');
  console.log('✓ SET BANK validation and SQLite persistence work');

  // INVOICE generates UNPAID INVOICE PNG with bank details + auto-waybill snippet
  r = await send(migratedOwner, 'INVOICE Ada Obi 2x Sneakers 25k each, delivery 3k');
  assert.equal(r.length, 2); // [image, auto-waybill text]
  assert.equal(r[0].type, 'image');
  assert.equal(r[0].receipt?.paymentStatus, 'UNPAID');
  assert.equal(r[0].receipt?.amountPaid, 0);
  assert.equal(r[0].receipt?.balanceDue, 53000);
  const invCode: string = r[0].receipt!.receiptNumber;
  // Invoices use the separate INV-#### sequence; direct sales stay RCP-####.
  assert.match(invCode, /^INV-\d{4}$/);
  assert.equal(
    r[0].receipt?.verifyUrl,
    getPublicVerifyTokenUrl(r[0].receipt!.verifyToken)
  );
  assert.match(r[0].receipt!.verifyUrl, /\/verify\//);
  assert.match(r[0].caption || '', /UNPAID INVOICE/i);
  assert.match(r[1].text || '', /📦 DISPATCH WAYBILL/);
  assert.match(r[1].text || '', /BALANCE DUE: ₦53,000/);
  fs.writeFileSync(path.join(tmpDir, 'sample-unpaid-invoice.png'), r[0].imageBuffer!);
  console.log(`✓ INVOICE generated UNPAID PNG (${Math.round(r[0].imageBuffer!.length / 1024)} KB) + auto-waybill`);

  // WAYBILL <CODE> standalone command
  r = await send(migratedOwner, `WAYBILL ${invCode}`);
  assert.equal(r[0].type, 'text');
  assert.match(r[0].text || '', new RegExp(`Ref: ${invCode}`));
  assert.match(r[0].text || '', /Not provided/);
  assert.match(r[0].text || '', /BALANCE DUE: ₦53,000/);

  // PAID <CODE> Moniepoint converts UNPAID -> PAID, balance_due = 0, re-renders PNG + PAID IN FULL waybill
  r = await send(migratedOwner, `PAID ${invCode} Moniepoint`);
  assert.equal(r.length, 2);
  assert.equal(r[0].type, 'image');
  assert.equal(r[0].receipt?.paymentStatus, 'PAID');
  assert.equal(r[0].receipt?.amountPaid, 53000);
  assert.equal(r[0].receipt?.balanceDue, 0);
  assert.match(r[0].caption || '', /Moniepoint/);
  assert.match(r[1].text || '', /PAID IN FULL/);
  const settledRow = await db.getReceiptById(r[0].receipt!.id);
  assert.equal(settledRow?.paymentStatus, 'PAID');
  assert.equal(settledRow?.balanceDue, 0);
  assert.equal(settledRow?.paymentMethod, 'Moniepoint');
  fs.writeFileSync(path.join(tmpDir, 'sample-invoice-settled.png'), r[0].imageBuffer!);
  console.log(`✓ PAID ${invCode} Moniepoint converted invoice to PAID receipt + updated waybill`);

  // Public QR verification HTML (/v/:receiptCode) & privacy masking
  assert.equal(maskCustomerName('Ada Obi'), 'Ada O***');
  assert.equal(maskCustomerName('Chidi Eze'), 'Chidi E***');
  assert.equal(maskCustomerName('Tunde'), 'T***');
  const foundByCode = await db.findReceiptByCode(invCode.toLowerCase());
  assert.ok(foundByCode);
  const verifyHtml = renderVerificationHtml(foundByCode.receipt, foundByCode.business);
  assert.match(verifyHtml, /Verified Authentic Receipt/);
  assert.match(verifyHtml, /Ada O\*\*\*/);
  assert.match(verifyHtml, new RegExp(invCode));
  assert.match(verifyHtml, /Moniepoint/);
  assert.match(verifyHtml, /PAID/);
  const notFoundHtml = renderNotFoundHtml('NOPE-9999');
  assert.match(notFoundHtml, /Receipt Not Found/);
  assert.match(notFoundHtml, /NOPE-9999/);
  console.log('✓ Public QR verification HTML (/v/:receiptCode) & masking verified');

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

  // 4. Phase 4 Security & Production Hardening Checks
  // 4a. Webhook Idempotency (processed_webhooks)
  assert.equal(await db.claimWebhookEvent('wamid.HBgLMjM0ODAz', 'whatsapp'), true);
  assert.equal(await db.claimWebhookEvent('wamid.HBgLMjM0ODAz', 'whatsapp'), false);
  assert.equal(await db.claimWebhookEvent('SLIP-TEST-REF-1', 'paystack'), true);
  assert.equal(await db.claimWebhookEvent('SLIP-TEST-REF-1', 'paystack'), false);
  await db.markWebhookEventOutcome('wamid.HBgLMjM0ODAz', 'whatsapp', 'failed', 'simulated failure');
  assert.equal(await db.claimWebhookEvent('wamid.HBgLMjM0ODAz', 'whatsapp'), false);
  console.log('✓ processed_webhooks deduplicates WhatsApp message IDs & Paystack references');

  // 4a-2. Meta webhook payload parsing (classic phone, wa_id-only, BSUID-only, statuses)
  const classicPayload = {
    entry: [
      {
        id: 'WABA123',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: 'PN1', display_phone_number: '2348000000000' },
              contacts: [{ wa_id: '2348012345678', user_id: 'US.classic1', profile: { name: 'Ada' } }],
              messages: [
                { id: 'wamid.classic', from: '2348012345678', from_user_id: 'US.classic1', type: 'text', text: { body: 'START' } },
              ],
            },
          },
        ],
      },
    ],
  };
  const classic = parseWhatsAppWebhookPayload(classicPayload);
  assert.equal(classic.length, 1);
  assert.equal(classic[0].waId, '2348012345678');
  assert.equal(classic[0].userId, 'US.classic1');
  assert.equal(classic[0].profileName, 'Ada');
  assert.equal(classic[0].text, 'START');

  const waOnlyPayload = {
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'PN1' },
              contacts: [{ wa_id: '2348098765432', user_id: 'US.waonly1', profile: { name: 'Tunde' } }],
              messages: [{ id: 'wamid.waonly', from_user_id: 'US.waonly1', type: 'text', text: { body: 'HI' } }],
            },
          },
        ],
      },
    ],
  };
  const waOnly = parseWhatsAppWebhookPayload(waOnlyPayload);
  assert.equal(waOnly.length, 1);
  assert.equal(waOnly[0].waId, '2348098765432');
  assert.equal(waOnly[0].userId, 'US.waonly1');

  const bsuidPayload = {
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'PN1' },
              contacts: [{ user_id: 'US.bsuidonly', profile: { username: 'ada.shop' } }],
              messages: [{ id: 'wamid.bsuid', from: 'US.bsuidonly', type: 'text', text: { body: 'START' } }],
            },
          },
        ],
      },
    ],
  };
  const bsuidParsed = parseWhatsAppWebhookPayload(bsuidPayload);
  assert.equal(bsuidParsed.length, 1);
  assert.equal(bsuidParsed[0].waId, undefined);
  assert.equal(bsuidParsed[0].userId, 'US.bsuidonly');

  const statusesPayload = {
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'PN1' },
              statuses: [{ id: 'wamid.classic', status: 'delivered', recipient_id: '2348012345678' }],
            },
          },
        ],
      },
    ],
  };
  assert.equal(parseWhatsAppWebhookPayload(statusesPayload).length, 0);
  assert.equal(normalizePhone(undefined), '');
  assert.equal(normalizePhone(null), '');
  console.log('✓ WhatsApp payload parser handles classic / wa_id-only / BSUID-only / statuses shapes');

  // 4a-3. Unknown senders are logged; BSUID-only START replies via recipient addressing
  const unknownSender = '2348019990001';
  const unknownReplies = await handleIncomingBotMessage(db, {
    senderPhone: unknownSender,
    text: 'Good afternoon',
    channel: 'simulator',
  });
  assert.equal(unknownReplies.length, 1);
  const unknownChats = await db.listChatMessages(unknownSender, 10);
  assert.ok(unknownChats.length >= 2);
  assert.ok(unknownChats.every((c) => c.businessId === null));

  const bizCountBefore = (await db.listBusinesses()).length;
  const bsuidReplies = await handleIncomingBotMessage(db, {
    senderPhone: '',
    senderUserId: 'US.testbsuid123',
    text: 'START',
    channel: 'whatsapp',
  });
  assert.equal(bsuidReplies.length, 1);
  assert.equal(bsuidReplies[0].recipientUserId, 'US.testbsuid123');
  assert.equal((await db.listBusinesses()).length, bizCountBefore);
  console.log('✓ Unknown senders logged; BSUID-only START replies via recipient addressing without creating a phone-keyed business');

  // 4b. Cryptographic Webhook Signature Verification
  const rawPayload = Buffer.from(JSON.stringify({ hello: 'slipbot' }));
  const waSecret = 'test_wa_app_secret';
  const validWaSig = `sha256=${crypto.createHmac('sha256', waSecret).update(rawPayload).digest('hex')}`;
  assert.equal(verifyWhatsAppSignature(rawPayload, validWaSig, waSecret), true);
  assert.equal(verifyWhatsAppSignature(rawPayload, 'sha256=deadbeef', waSecret), false);
  assert.equal(verifyWhatsAppSignature(rawPayload, undefined, waSecret), false);
  assert.equal(verifyWhatsAppSignature(rawPayload, undefined, ''), true);

  const psSecret = 'test_paystack_secret';
  const validPsSig = crypto.createHmac('sha512', psSecret).update(rawPayload).digest('hex');
  assert.equal(verifyPaystackSignature(rawPayload, validPsSig, psSecret), true);
  assert.equal(verifyPaystackSignature(rawPayload, 'bad-sig', psSecret), false);
  assert.equal(verifyPaystackSignature(rawPayload, undefined, psSecret), false);
  assert.equal(verifyPaystackSignature(rawPayload, undefined, ''), true);
  console.log('✓ HMAC-SHA256 (Meta) & HMAC-SHA512 (Paystack) signature verification work');

  // 4b-2. Server-side Paystack charge matcher (amount/reference/business)
  const fakePayment = {
    reference: 'SLIP-TEST-VERIFY',
    amountNgn: 5000,
    businessId: 'biz_test_1',
  } as Parameters<typeof paystackChargeMatches>[0];
  assert.equal(
    paystackChargeMatches(fakePayment, {
      ok: true,
      status: 'success',
      amountKobo: 500000,
      reference: 'SLIP-TEST-VERIFY',
      metadata: { businessId: 'biz_test_1' },
    }),
    true
  );
  assert.equal(
    paystackChargeMatches(fakePayment, { ok: true, status: 'success', amountKobo: 100000 }),
    false
  ); // wrong amount
  assert.equal(
    paystackChargeMatches(fakePayment, {
      ok: true,
      status: 'success',
      amountKobo: 500000,
      reference: 'SLIP-OTHER',
    }),
    false
  ); // wrong reference
  assert.equal(
    paystackChargeMatches(fakePayment, { ok: false, message: 'declined' }),
    false
  ); // not successful
  assert.equal(
    paystackChargeMatches(fakePayment, {
      ok: true,
      status: 'success',
      amountKobo: 500000,
      metadata: { businessId: 'biz_other' },
    }),
    false
  ); // wrong business metadata
  console.log('✓ Paystack charge matcher validates status, amount, reference and business');

  // 4b-3. Checkout completion gating: sandbox auto-fulfills (idempotently),
  // while a pending Paystack order cannot self-fulfill without gateway verification.
  const checkoutBiz = await db.createBusiness({
    ownerPhone: '2348055550001',
    name: 'Checkout Gating Shop',
    currencyCode: 'NGN',
    currencySymbol: '₦',
    receiptPrefix: 'CHK',
    onboardingStep: 'completed',
  });

  const sandboxPayment = await createBillingCheckout(db, checkoutBiz, 'payg_starter');
  assert.equal(sandboxPayment.provider, 'sandbox');
  const sandboxDone = await completeCheckoutPayment(db, sandboxPayment.reference);
  assert.equal(sandboxDone.kind, 'completed');
  if (sandboxDone.kind === 'completed') assert.equal(sandboxDone.result.applied, true);
  assert.equal((await db.getBusinessById(checkoutBiz.id))!.receiptCreditsBalance, 50);

  const sandboxAgain = await completeCheckoutPayment(db, sandboxPayment.reference);
  assert.equal(sandboxAgain.kind, 'completed');
  if (sandboxAgain.kind === 'completed') assert.equal(sandboxAgain.result.applied, false);
  assert.equal((await db.getBusinessById(checkoutBiz.id))!.receiptCreditsBalance, 50);

  const paystackRef = `SLIP-TEST-PS-${Date.now()}`;
  await db.createPayment({
    businessId: checkoutBiz.id,
    reference: paystackRef,
    provider: 'paystack',
    amountNgn: 2000,
    status: 'pending',
    checkoutUrl: 'https://api.paystack.co/transaction/initialize/test',
    planTarget: 'free',
    purchaseType: 'payg_growth',
    credits: 120,
    modeBCredits: 20,
    metadata: {
      businessId: checkoutBiz.id,
      ownerPhone: checkoutBiz.ownerPhone,
      purchaseType: 'payg_growth',
      credits: 120,
      modeBCredits: 20,
      planTarget: 'free',
    },
  });
  const paystackDone = await completeCheckoutPayment(db, paystackRef);
  assert.equal(paystackDone.kind, 'verification_failed');
  assert.equal((await db.getPaymentByReference(paystackRef))!.status, 'pending');
  // No credits granted to the Paystack order.
  assert.equal((await db.getBusinessById(checkoutBiz.id))!.receiptCreditsBalance, 50);
  console.log('✓ Checkout completion: sandbox auto-fulfills idempotently; Paystack requires verification');

  // 4c. Atomic receipt sequence numbering (concurrent owner + staff)
  const beforeSeq = (await db.getBusinessById(biz.id))!.lastReceiptSeq ?? 0;
  const concurrentReceipts = await Promise.all([
    db.createReceipt({
      businessId: biz.id,
      createdByPhone: migratedOwner,
      customerName: 'Owner Sale',
      customerPhone: null,
      items: [{ name: 'Item A', quantity: 1, unitPrice: 1000, lineTotal: 1000 }],
      subtotal: 1000,
      discount: 0,
      deliveryFee: 0,
      total: 1000,
      amountPaid: 1000,
      balanceDue: 0,
      paymentStatus: 'PAID',
      paymentMethod: 'Transfer',
      currencyCode: 'NGN',
      currencySymbol: '₦',
      rawMessage: 'owner concurrent',
      deliveryMode: 'mode_a',
      showWatermark: false,
    }),
    db.createReceipt({
      businessId: biz.id,
      createdByPhone: '2348035556666',
      customerName: 'Staff Sale',
      customerPhone: null,
      items: [{ name: 'Item B', quantity: 1, unitPrice: 2000, lineTotal: 2000 }],
      subtotal: 2000,
      discount: 0,
      deliveryFee: 0,
      total: 2000,
      amountPaid: 2000,
      balanceDue: 0,
      paymentStatus: 'PAID',
      paymentMethod: 'Cash',
      currencyCode: 'NGN',
      currencySymbol: '₦',
      rawMessage: 'staff concurrent',
      deliveryMode: 'mode_a',
      showWatermark: false,
    }),
  ]);
  const seqNumbers = new Set(concurrentReceipts.map((c) => c.receiptNumber));
  assert.equal(seqNumbers.size, 2);
  assert.equal((await db.getBusinessById(biz.id))!.lastReceiptSeq, beforeSeq + 2);
  console.log('✓ Atomic last_receipt_seq prevents duplicate receipt numbers under concurrency');

  // 4d. Strict tenant isolation for FIND, PAID, WAYBILL & updateReceiptPayment
  const tenantB = await db.createBusiness({
    ownerPhone: '2348077770000',
    name: 'Tenant B Shop',
    currencyCode: 'NGN',
    currencySymbol: '₦',
    receiptPrefix: 'TNB',
    onboardingStep: 'completed',
  });
  const bizAReceipt = concurrentReceipts[0];
  const findB = await send(tenantB.ownerPhone, `FIND ${bizAReceipt.receiptNumber}`);
  assert.match(findB[0].text || '', /No receipt found/i);
  const waybillB = await send(tenantB.ownerPhone, `WAYBILL ${bizAReceipt.receiptNumber}`);
  assert.match(waybillB[0].text || '', /No receipt or invoice found/i);
  const paidB = await send(tenantB.ownerPhone, `PAID ${bizAReceipt.receiptNumber} Cash`);
  assert.match(paidB[0].text || '', /No invoice or receipt found/i);
  assert.equal(
    await db.updateReceiptPayment(
      bizAReceipt.id,
      { amountPaid: 0, balanceDue: bizAReceipt.total, paymentStatus: 'UNPAID' },
      tenantB.id
    ),
    null
  );
  console.log('✓ Strict tenant isolation verified for FIND, WAYBILL, PAID & updateReceiptPayment');

  // 4d-2. Token verification is globally unique and tenant-safe even when
  // receipt codes collide (every merchant can have their own RCP-0001).
  const tenantBReceipt = await db.createReceipt({
    businessId: tenantB.id,
    createdByPhone: tenantB.ownerPhone,
    customerName: 'Tenant B Customer',
    customerPhone: null,
    items: [{ name: 'Item X', quantity: 1, unitPrice: 1000, lineTotal: 1000 }],
    subtotal: 1000,
    discount: 0,
    deliveryFee: 0,
    total: 1000,
    amountPaid: 1000,
    balanceDue: 0,
    paymentStatus: 'PAID',
    paymentMethod: 'Cash',
    currencyCode: 'NGN',
    currencySymbol: '₦',
    rawMessage: 'tenant b token isolation',
    deliveryMode: 'mode_a',
    showWatermark: true,
  });
  assert.notEqual(tenantBReceipt.verifyToken, bizAReceipt.verifyToken);
  const tokenForB = await db.getReceiptByVerifyToken(tenantBReceipt.verifyToken);
  assert.equal(tokenForB?.business.id, tenantB.id);
  assert.equal(tokenForB?.receipt.id, tenantBReceipt.id);
  const tokenForA = await db.getReceiptByVerifyToken(bizAReceipt.verifyToken);
  assert.equal(tokenForA?.business.id, biz.id);
  assert.equal(tokenForA?.receipt.id, bizAReceipt.id);
  console.log('✓ Token verification resolves each receipt to its own tenant (code-collision safe)');

  // 4d-3. The shared verification renderer must show the TRUE payment status,
  // paid amount and balance (regression for the hardcoded "PAID" badge).
  assert.ok(storedPart, 'expected the PART_PAID receipt to be stored');
  const partHtml = renderVerificationHtml(storedPart!, biz);
  assert.match(partHtml, /PART_PAID/);
  assert.match(partHtml, /Amount Paid/);
  assert.match(partHtml, /Balance Due/);
  assert.match(partHtml, /30,000/);
  assert.match(partHtml, /24,000/);

  const unpaidStatusReceipt = await db.createReceipt({
    businessId: biz.id,
    createdByPhone: migratedOwner,
    customerName: 'Unpaid Status Check',
    customerPhone: null,
    items: [{ name: 'Custom Order', quantity: 1, unitPrice: 7000, lineTotal: 7000 }],
    subtotal: 7000,
    discount: 0,
    deliveryFee: 0,
    total: 7000,
    amountPaid: 0,
    balanceDue: 7000,
    paymentStatus: 'UNPAID',
    paymentMethod: 'Transfer',
    currencyCode: 'NGN',
    currencySymbol: '₦',
    rawMessage: 'unpaid status render check',
    deliveryMode: 'mode_a',
    showWatermark: true,
  });
  const unpaidHtml = renderVerificationHtml(unpaidStatusReceipt, biz);
  assert.match(unpaidHtml, /UNPAID/);
  assert.match(unpaidHtml, /Amount Due/);
  assert.match(unpaidHtml, /7,000/);

  const paidStatusHtml = renderVerificationHtml(bizAReceipt, biz);
  assert.match(paidStatusHtml, /PAID/);
  assert.doesNotMatch(paidStatusHtml, /NaN/);
  console.log('✓ Verification HTML renders PAID / PART_PAID / UNPAID with paid and balance amounts');

  // 4e. Africa/Lagos (UTC+1) timezone boundaries
  // 2026-12-30T23:30:00Z == 2026-12-31T00:30:00+01:00 (WAT)
  const lateUtc = new Date('2026-12-30T23:30:00.000Z');
  assert.equal(startOfTodayLagosIso(lateUtc), '2026-12-30T23:00:00.000Z');
  // 2026-12-01T00:30:00Z == 2026-12-01T01:30:00+01:00 (WAT)
  assert.equal(startOfMonthLagosIso(new Date('2026-12-01T00:30:00.000Z')), '2026-11-30T23:00:00.000Z');
  // 2026-12-27T23:30:00Z (Sunday UTC) == 2026-12-28T00:30:00+01:00 (Monday WAT)
  assert.equal(startOfWeekLagosIso(new Date('2026-12-27T23:30:00.000Z')), '2026-12-27T23:00:00.000Z');
  console.log('✓ Africa/Lagos (UTC+1) TODAY/WEEK/MONTH boundaries verified');

  // 4f. Satori + Resvg concurrency limiter (max 2 concurrent renders)
  const renderBiz = (await db.getBusinessById(biz.id))!;
  const renderedBuffers = await Promise.all(
    Array.from({ length: 4 }, () => renderReceiptPng(bizAReceipt, renderBiz))
  );
  assert.equal(renderedBuffers.length, 4);
  assert.ok(renderedBuffers.every((b) => b.length > 10000));
  const stats = getRenderConcurrencyStats();
  assert.equal(stats.max, 2);
  assert.equal(stats.active, 0);
  assert.ok(stats.peak <= 2);
  console.log(`✓ Render concurrency limiter verified (peak=${stats.peak}, max=${stats.max})`);

  // 5. Phase 5: Multi-Template Engine & Pro/PAYG Custom Template Upload
  const defaultSettings = await getPricingConfig(db);
  assert.equal(defaultSettings.paygCustomTemplateCreditCost, 10);

  // 5a. All 4 built-in templates render valid PNG buffers
  const builtInTemplates = ['modern', 'banner', 'booklet', 'thermal'] as const;
  for (const tpl of builtInTemplates) {
    const png = await renderReceiptPng(bizAReceipt, { ...renderBiz, templateKey: tpl });
    assert.ok(png.length > 10000, `Expected valid PNG for template ${tpl}`);
    assert.equal(png[0], 0x89);
    assert.equal(png[1], 0x50);
    assert.equal(png[2], 0x4e);
    assert.equal(png[3], 0x47);
    fs.writeFileSync(path.join(tmpDir, `sample-tpl-${tpl}.png`), png);
  }
  console.log('✓ All 4 built-in templates (modern, banner, booklet, thermal) rendered valid PNGs');

  // 5b. UPDATE TEMPLATE menu + numbered reply + banner tip + direct command
  r = await send(migratedOwner, 'UPDATE TEMPLATE');
  assert.match(r[0].text || '', /1\. \*Modern\*/);
  assert.match(r[0].text || '', /2\. \*Full-Header Banner\*/);
  r = await send(migratedOwner, '2');
  assert.match(r[0].text || '', /Full-Header Banner/);
  assert.match(r[0].text || '', /UPDATE LOGO/i);
  assert.equal((await db.getBusinessById(biz.id))!.templateKey, 'banner');
  r = await send(migratedOwner, 'UPDATE TEMPLATE thermal');
  assert.equal((await db.getBusinessById(biz.id))!.templateKey, 'thermal');
  console.log('✓ UPDATE TEMPLATE menu, reply selection, and banner tip verified');

  // Prepare a valid clean PNG background image buffer via Resvg (no external deps)
  const { Resvg } = await import('@resvg/resvg-js');
  const bgSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="#F8FAFC"/><rect width="800" height="44" fill="#0F766E"/><rect y="956" width="800" height="44" fill="#0F766E"/></svg>`;
  const cleanBgPng = Buffer.from(new Resvg(bgSvg, { fitTo: { mode: 'width', value: 800 } }).render().asPng());

  // 5c. Pro user uploads custom template -> 0 credits deducted
  const proCreditsBefore = (await db.getBusinessById(biz.id))!.receiptCreditsBalance;
  r = await send(migratedOwner, 'UPLOAD TEMPLATE');
  assert.match(r[0].text || '', /CLEAN, BLANK letterhead/i);
  assert.match(r[0].text || '', /0 extra credits/i);
  r = await handleIncomingBotMessage(db, {
    senderPhone: migratedOwner,
    text: '',
    imageBuffer: cleanBgPng,
    imageMimeType: 'image/png',
    channel: 'simulator',
  });
  assert.match(r[0].text || '', /Custom receipt background saved/i);
  const proAfter = (await db.getBusinessById(biz.id))!;
  assert.equal(proAfter.templateKey, 'custom_bg');
  assert.equal(proAfter.receiptCreditsBalance, proCreditsBefore);
  assert.ok(proAfter.customTemplateBg?.startsWith('data:image/'));
  const customPng = await renderReceiptPng(bizAReceipt, proAfter);
  assert.ok(customPng.length > 10000);
  fs.writeFileSync(path.join(tmpDir, 'sample-tpl-custom-bg.png'), customPng);
  console.log(`✓ Pro UPLOAD TEMPLATE works (0 credits deducted) & custom_bg PNG rendered (${Math.round(customPng.length / 1024)} KB)`);

  // 5d. Free user with insufficient credits is blocked
  const freeBiz = await db.createBusiness({
    ownerPhone: '2348066661111',
    name: 'Free Shop',
    currencyCode: 'NGN',
    currencySymbol: '₦',
    receiptPrefix: 'FRE',
    onboardingStep: 'completed',
  });
  r = await send(freeBiz.ownerPhone, 'UPLOAD TEMPLATE');
  assert.match(r[0].text || '', /10 receipt credits/i);
  assert.match(r[0].text || '', /UPGRADE/i);
  assert.match(r[0].text || '', /BUY CREDITS/i);
  assert.equal((await db.getBusinessById(freeBiz.id))!.customTemplateBg, null);
  console.log('✓ Free user with 0 credits blocked from UPLOAD TEMPLATE');

  // 5e. PAYG user with enough credits succeeds and deducts payg_custom_template_credit_cost (10)
  await db.updateBusiness(freeBiz.id, { receiptCreditsBalance: 15 });
  r = await send(freeBiz.ownerPhone, 'UPLOAD TEMPLATE');
  assert.match(r[0].text || '', /deduct \*10 receipt credits\*/i);
  r = await handleIncomingBotMessage(db, {
    senderPhone: freeBiz.ownerPhone,
    text: '',
    imageBuffer: cleanBgPng,
    imageMimeType: 'image/png',
    channel: 'simulator',
  });
  const paygAfter = (await db.getBusinessById(freeBiz.id))!;
  assert.equal(paygAfter.templateKey, 'custom_bg');
  assert.equal(paygAfter.receiptCreditsBalance, 5); // 15 - 10
  assert.ok(paygAfter.customTemplateBg?.startsWith('data:image/'));
  console.log('✓ PAYG UPLOAD TEMPLATE deducted 10 credits (15 -> 5) and saved custom background');

  // 5f. CLEAR TEMPLATE reverts to modern; CLEAR TEMPLATE ALL also clears background
  r = await send(freeBiz.ownerPhone, 'CLEAR TEMPLATE');
  assert.equal((await db.getBusinessById(freeBiz.id))!.templateKey, 'modern');
  assert.ok((await db.getBusinessById(freeBiz.id))!.customTemplateBg);
  r = await send(freeBiz.ownerPhone, 'CLEAR TEMPLATE ALL');
  assert.equal((await db.getBusinessById(freeBiz.id))!.templateKey, 'modern');
  assert.equal((await db.getBusinessById(freeBiz.id))!.customTemplateBg, null);
  // Fallback: custom_bg with null background renders cleanly via modern fallback
  const fallbackPng = await renderReceiptPng(bizAReceipt, {
    ...renderBiz,
    templateKey: 'custom_bg',
    customTemplateBg: null,
  });
  assert.ok(fallbackPng.length > 10000);
  console.log('✓ CLEAR TEMPLATE reverts cleanly & null custom_bg falls back to modern');

  // --- Phase 6: Vendor Signatures (Onboarding, Background Removal, Commands, 5 Templates) ---
  // 6a. processSignatureImage() removes white paper pixels (alpha = 0), preserves dark ink, resizes <= 400px, <= 30KB
  const sigSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="300" viewBox="0 0 800 300">
    <rect width="800" height="300" fill="#FAF9F6"/>
    <path d="M120 200 C180 80, 260 220, 340 120 C410 60, 460 230, 560 150 C620 110, 650 180, 690 160" fill="none" stroke="#111827" stroke-width="14" stroke-linecap="round"/>
  </svg>`;
  const rawSigPng = Buffer.from(new Resvg(sigSvg).render().asPng());
  const processedSig = processSignatureImage(rawSigPng, 'image/png');
  assert.ok(processedSig.dataUri.startsWith('data:image/png;base64,'));
  assert.ok(processedSig.width <= MAX_SIGNATURE_WIDTH, `Expected width <= ${MAX_SIGNATURE_WIDTH}, got ${processedSig.width}`);
  assert.ok(processedSig.bytes <= MAX_SIGNATURE_BYTES, `Expected bytes <= ${MAX_SIGNATURE_BYTES}, got ${processedSig.bytes}`);
  // Decode processed PNG with Resvg to verify corner paper pixel is transparent (alpha = 0) & ink pixels exist
  const checkSigResvg = new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${processedSig.width}" height="${processedSig.height}"><image href="${processedSig.dataUri}" width="${processedSig.width}" height="${processedSig.height}"/></svg>`
  ).render();
  const checkPixels = checkSigResvg.pixels;
  assert.equal(checkPixels[3], 0, 'Expected top-left paper pixel alpha to be 0 (transparent)');
  let opaqueInkCount = 0;
  for (let i = 3; i < checkPixels.length; i += 4) {
    if (checkPixels[i] > 200) opaqueInkCount += 1;
  }
  assert.ok(opaqueInkCount > 50, 'Expected dark ink stroke pixels to be preserved');
  console.log(`✓ processSignatureImage() removed background, kept ink (${processedSig.width}x${processedSig.height}, ${Math.round(processedSig.bytes / 1024 * 10) / 10} KB)`);

  // 6a-2. Dim/warm paper photo: adaptive removal must still strip the sheet (regression:
  // fixed lum>=210 threshold left a beige rectangle attached to the receipt).
  const warmSigSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="300" viewBox="0 0 800 300">
    <rect width="800" height="300" fill="#D8C69F"/>
    <rect x="0" y="210" width="800" height="90" fill="#B7A67F"/>
    <path d="M120 200 C180 80, 260 220, 340 120 C410 60, 460 230, 560 150 C620 110, 650 180, 690 160" fill="none" stroke="#111827" stroke-width="14" stroke-linecap="round"/>
  </svg>`;
  const warmProcessed = processSignatureImage(Buffer.from(new Resvg(warmSigSvg).render().asPng()), 'image/png');
  const warmResvg = new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${warmProcessed.width}" height="${warmProcessed.height}"><image href="${warmProcessed.dataUri}" width="${warmProcessed.width}" height="${warmProcessed.height}"/></svg>`
  ).render();
  assert.equal(warmResvg.pixels[3], 0, 'Expected dim/warm paper corner alpha to be 0 (transparent)');
  let warmOpaque = 0;
  let warmTotal = 0;
  for (let i = 3; i < warmResvg.pixels.length; i += 4) {
    warmTotal += 1;
    if (warmResvg.pixels[i] > 200) warmOpaque += 1;
  }
  assert.ok(warmOpaque > 50, 'Expected ink preserved on warm paper');
  assert.ok(warmOpaque / warmTotal < 0.35, `Expected paper mostly transparent, opaque fraction ${(warmOpaque / warmTotal).toFixed(2)}`);
  console.log('✓ processSignatureImage() strips dim/warm paper (adaptive threshold), not just pure white');

  // 6b. Onboarding signature capture: typed name (with optional SIGN prefix + 32 char limit)
  const sigTypedPhone = '2348091112222';
  await send(sigTypedPhone, 'START');
  await send(sigTypedPhone, 'Typed Sig Shop');
  await send(sigTypedPhone, 'SKIP');
  await send(sigTypedPhone, 'SKIP');
  await send(sigTypedPhone, 'OK');
  await send(sigTypedPhone, 'SKIP');
  r = await send(sigTypedPhone, 'SKIP');
  assert.match(r[0].text || '', /Almost done! Add your receipt signature/i);
  r = await send(sigTypedPhone, 'SIGN Ada Obi Very Long Signature Name Exceeding Thirty Two Chars');
  assert.match(r[0].text || '', /ready/i);
  const typedBiz = (await db.getBusinessByOwnerPhone(sigTypedPhone))!;
  assert.equal(typedBiz.onboardingStep, 'completed');
  assert.equal(typedBiz.signatureImage, null);
  assert.equal(typedBiz.signatureText, 'Ada Obi Very Long Signature Name');
  assert.equal(typedBiz.signatureText!.length, 32);
  console.log('✓ START onboarding typed signature strips SIGN prefix and caps at 32 chars');

  // 6c. Onboarding signature capture: photo upload
  const sigPhotoPhone = '2348093334444';
  await send(sigPhotoPhone, 'START');
  await send(sigPhotoPhone, 'Photo Sig Shop');
  await send(sigPhotoPhone, 'SKIP');
  await send(sigPhotoPhone, 'SKIP');
  await send(sigPhotoPhone, 'OK');
  await send(sigPhotoPhone, 'SKIP');
  r = await send(sigPhotoPhone, 'SKIP');
  assert.match(r[0].text || '', /Almost done! Add your receipt signature/i);
  r = await handleIncomingBotMessage(db, {
    senderPhone: sigPhotoPhone,
    text: '',
    imageBuffer: rawSigPng,
    imageMimeType: 'image/png',
    channel: 'simulator',
  });
  assert.match(r[0].text || '', /ready/i);
  const photoBiz = (await db.getBusinessByOwnerPhone(sigPhotoPhone))!;
  assert.equal(photoBiz.onboardingStep, 'completed');
  assert.ok(photoBiz.signatureImage?.startsWith('data:image/png;base64,'));
  assert.equal(photoBiz.signatureText, null);
  console.log('✓ START onboarding photo signature processes and saves transparent PNG');

  // 6d. Standalone commands: HELP, UPDATE SIGNATURE, SIGN <Name>, CLEAR SIGNATURE
  r = await send(migratedOwner, 'HELP');
  assert.match(r[0].text || '', /UPDATE SIGNATURE/i);
  assert.match(r[0].text || '', /SIGN <Name>/i);
  assert.match(r[0].text || '', /CLEAR SIGNATURE/i);

  r = await send(migratedOwner, 'UPDATE SIGNATURE');
  assert.match(r[0].text || '', /dark pen on plain white paper/i);
  r = await handleIncomingBotMessage(db, {
    senderPhone: migratedOwner,
    text: '',
    imageBuffer: rawSigPng,
    imageMimeType: 'image/png',
    channel: 'simulator',
  });
  assert.match(r[0].text || '', /Signature photo saved/i);
  let sigBiz = (await db.getBusinessById(biz.id))!;
  assert.ok(sigBiz.signatureImage?.startsWith('data:image/png;base64,'));
  assert.equal(sigBiz.signatureText, null);

  r = await send(migratedOwner, 'SIGN Ada Obi');
  assert.match(r[0].text || '', /Ada Obi/);
  sigBiz = (await db.getBusinessById(biz.id))!;
  assert.equal(sigBiz.signatureText, 'Ada Obi');
  assert.equal(sigBiz.signatureImage, null);

  // 6e. Render all 5 templates with typed script signature AND transparent image signature
  const allTemplates = ['modern', 'banner', 'booklet', 'thermal', 'custom_bg'] as const;
  for (const tpl of allTemplates) {
    const withTextPng = await renderReceiptPng(bizAReceipt, {
      ...proAfter,
      templateKey: tpl,
      signatureText: 'Ada Obi',
      signatureImage: null,
    });
    assert.ok(withTextPng.length > 10000, `Expected valid PNG for ${tpl} with signatureText`);

    const withImgPng = await renderReceiptPng(bizAReceipt, {
      ...proAfter,
      templateKey: tpl,
      signatureText: null,
      signatureImage: processedSig.dataUri,
    });
    assert.ok(withImgPng.length > 10000, `Expected valid PNG for ${tpl} with signatureImage`);
  }
  console.log('✓ All 5 templates rendered cleanly with both script text & transparent photo signatures');

  // 6f. Cashier-fill mapped form: recognize the classic blank form by image
  // fingerprint and render a coordinate-filled PNG over its artwork.
  const classicJpg = fs.readFileSync(path.resolve('assets/templates/classic-receipt-form.jpg'));
  const classicUri = 'data:image/jpeg;base64,' + classicJpg.toString('base64');
  const classicProfile = matchTemplateProfile(classicUri, { width: 489, height: 693 });
  assert.equal(classicProfile?.id, 'classic-receipt-form-v1');
  const mappedBiz = {
    ...proAfter,
    templateKey: 'mapped_form' as const,
    templateProfile: classicProfile!.id,
  };
  const mappedPng = await renderReceiptPng(bizAReceipt, mappedBiz);
  assert.ok(mappedPng.length > 10000);
  assert.equal(mappedPng[0], 0x89);
  assert.equal(mappedPng[1], 0x50);
  fs.writeFileSync(path.join(tmpDir, 'sample-mapped-form.png'), mappedPng);
  console.log(`✓ Classic form auto-recognized; cashier-filled PNG rendered (${Math.round(mappedPng.length / 1024)} KB)`);

  r = await send(migratedOwner, 'CLEAR SIGNATURE');
  assert.match(r[0].text || '', /cleared/i);
  sigBiz = (await db.getBusinessById(biz.id))!;
  assert.equal(sigBiz.signatureImage, null);
  assert.equal(sigBiz.signatureText, null);
  console.log('✓ UPDATE SIGNATURE, SIGN <Name>, CLEAR SIGNATURE, and HELP menu work');

  await db.close();
  console.log('--- ALL CHECKS PASSED ---');
}

run().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
