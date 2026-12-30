import type { Business, Receipt, ReceiptItem } from '../types.js';
import { formatMoney } from '../utils/currency.js';
import { formatDisplayPhone } from '../utils/phone.js';

const LOGISTICS_ITEM_REGEX = /\b(?:delivery|dispatch|waybill|rider|gig|park|shipping|logistics)\b/i;

/**
 * Detects whether a receipt/invoice includes any delivery, waybill, or dispatch item.
 */
export function hasLogisticsLineItem(items: ReceiptItem[], deliveryFee = 0): boolean {
  if (deliveryFee > 0) return true;
  return items.some((item) => LOGISTICS_ITEM_REGEX.test(item.name));
}

/**
 * Builds the copy-pasteable dispatch rider waybill summary sent alongside receipts
 * containing delivery/waybill items or requested via `WAYBILL <CODE>`.
 */
export function formatWaybillSummary(
  business: Pick<Business, 'name'>,
  receipt: Pick<
    Receipt,
    | 'receiptNumber'
    | 'customerName'
    | 'customerPhone'
    | 'items'
    | 'deliveryFee'
    | 'paymentStatus'
    | 'balanceDue'
    | 'currencySymbol'
    | 'currencyCode'
  >
): string {
  const businessName = business.name || 'Merchant';
  const phoneDisplay = receipt.customerPhone
    ? formatDisplayPhone(receipt.customerPhone)
    : 'Not provided';

  const itemParts = receipt.items.map((i) => `${i.quantity}x ${i.name}`);
  if (receipt.deliveryFee > 0) {
    itemParts.push('Delivery');
  }
  const itemSummary = itemParts.join(', ') || 'No items';

  const isSettled = receipt.paymentStatus === 'PAID' || receipt.balanceDue <= 0;
  const statusLine = isSettled
    ? 'PAID IN FULL'
    : `BALANCE DUE: ${formatMoney(receipt.balanceDue, receipt.currencySymbol, receipt.currencyCode)}`;

  return [
    `📦 DISPATCH WAYBILL — ${businessName}`,
    `Ref: ${receipt.receiptNumber}`,
    `Customer: ${receipt.customerName} (${phoneDisplay})`,
    `Items: ${itemSummary}`,
    `Status: ${statusLine}`,
  ].join('\n');
}
