import { getDb } from '../db/index.js';
import { handleIncomingBotMessage } from '../services/botEngine.js';

async function seed() {
  const db = await getDb();
  const existing = await db.listBusinesses();
  if (existing.length > 0) {
    console.log(`Database already has ${existing.length} business(es). Skipping seed.`);
    await db.close();
    return;
  }

  // 1. Free-tier Nigerian vendor (default ₦ NGN, watermark ON)
  const ada = await db.createBusiness({
    ownerPhone: '2348031112233',
    name: 'Ada Kicks Lagos',
    displayPhone: '+234 803 111 2233',
    address: '14 Admiralty Way, Lekki Phase 1, Lagos',
    currencyCode: 'NGN',
    currencySymbol: '₦',
    receiptPrefix: 'AKL',
    footerNote: 'Exchange within 48 hrs with receipt. Thank you for shopping!',
    accentColor: '#0F766E',
    plan: 'free',
    onboardingStep: 'completed',
  });

  await handleIncomingBotMessage(db, {
    senderPhone: ada.ownerPhone,
    text: 'Paid! Chidi Eze bought 2x Air sneakers at 25,000 each and 1x Crew Socks at 3,000. Delivery 2,500. Transfer confirmed.',
    channel: 'simulator',
  });

  // 2. Pro-tier Nigerian vendor (₦ NGN, NO watermark, staff account enabled)
  const zuri = await db.createBusiness({
    ownerPhone: '2348094445566',
    name: 'Zuri Skincare Studio',
    displayPhone: '+234 809 444 5566',
    address: '28 Adeola Odeku, Victoria Island, Lagos',
    currencyCode: 'NGN',
    currencySymbol: '₦',
    receiptPrefix: 'ZUR',
    footerNote: 'Glow naturally. Follow @zuriskincareng on Instagram.',
    accentColor: '#1E293B',
    plan: 'pro',
    onboardingStep: 'completed',
  });
  await db.addStaff(zuri.id, '2348127778899', 'Shop Assistant (Tunde)');
  await db.updateBusiness(zuri.id, { modeBEnabled: true });

  await handleIncomingBotMessage(db, {
    senderPhone: zuri.ownerPhone,
    text: 'Titi Balogun bought 1x Vitamin C Serum at 18,500, 2x Shea Glow Butter at 12k each, discount 2,500, delivery 3,000, POS paid.',
    channel: 'simulator',
  });

  // 3. International custom-currency vendor (GBP £ — set by admin)
  const london = await db.createBusiness({
    ownerPhone: '447700900412',
    name: 'Kemi London Studio',
    displayPhone: '+44 7700 900412',
    address: '42 Shoreditch High St, London E1 6JJ',
    currencyCode: 'GBP',
    currencySymbol: '£',
    receiptPrefix: 'KLS',
    footerNote: 'Returns accepted within 14 days unworn with tags.',
    accentColor: '#9A3412',
    plan: 'pro',
    onboardingStep: 'completed',
  });

  await handleIncomingBotMessage(db, {
    senderPhone: london.ownerPhone,
    text: 'Sarah Jenkins bought 1x Ankara Silk Scarf at 45, 2x Linen Tote Bag at 32 each. Shipping 6. Card paid.',
    channel: 'simulator',
  });

  console.log('Seeded 3 sample businesses with real PNG receipts!');
  await db.close();
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
