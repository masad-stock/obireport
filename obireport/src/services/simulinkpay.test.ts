import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  CUSTOM_CREDIT_PRICE_KES,
  MAX_CUSTOM_CREDITS,
  getCustomCreditAmountKes,
  isValidCustomCreditCount,
  mapGatewayStatus,
  normalizeKenyanPhone,
  parseSimulinkPayWebhook,
  verifySimulinkPayWebhookSignature,
} from './simulinkpay.ts';

test('custom credit pricing is bounded by the maximum payment amount', () => {
  assert.equal(getCustomCreditAmountKes(3), 3 * CUSTOM_CREDIT_PRICE_KES);
  assert.equal(isValidCustomCreditCount(1), true);
  assert.equal(isValidCustomCreditCount(MAX_CUSTOM_CREDITS), true);
  assert.equal(isValidCustomCreditCount(0), false);
  assert.equal(isValidCustomCreditCount(MAX_CUSTOM_CREDITS + 1), false);
  assert.equal(isValidCustomCreditCount(1.5), false);
  assert.equal(isValidCustomCreditCount('3'), false);
});

test('normalizes common Kenyan phone formats', () => {
  assert.equal(normalizeKenyanPhone('0712 345 678'), '254712345678');
  assert.equal(normalizeKenyanPhone('+254712345678'), '254712345678');
  assert.equal(normalizeKenyanPhone('254712345678'), '254712345678');
  assert.equal(normalizeKenyanPhone('0112345678'), '254112345678');
});

test('rejects invalid Kenyan phone formats', () => {
  assert.equal(normalizeKenyanPhone('123'), null);
  assert.equal(normalizeKenyanPhone('0700'), null);
  assert.equal(normalizeKenyanPhone('+15551234567'), null);
});

test('verifies SimulinkPay HMAC webhook signatures safely', () => {
  const secret = 'whsec_test_secret_12345';
  const payload = JSON.stringify({ id: 1, type: 'payment.succeeded', payment: { id: 99, amount: 650, currency: 'KES' } });
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');

  assert.equal(verifySimulinkPayWebhookSignature(payload, sig, secret), true);
  assert.equal(verifySimulinkPayWebhookSignature(payload, `sha256=${sig.toUpperCase()}`, secret), true);
  assert.equal(verifySimulinkPayWebhookSignature(payload, '0'.repeat(64), secret), false);
  assert.equal(verifySimulinkPayWebhookSignature(payload, 'invalid-hex', secret), false);
  assert.equal(verifySimulinkPayWebhookSignature(payload, undefined, secret), false);
});

test('parseSimulinkPayWebhook validates payload structure and rejects malformed events', () => {
  const valid = parseSimulinkPayWebhook(
    JSON.stringify({
      id: 10,
      type: 'payment.succeeded',
      payment: {
        id: 501,
        status: 'succeeded',
        amount: 650,
        currency: 'KES',
        reference: 'OBI-TEST',
        receipt_number: 'RKT123',
      },
    })
  );
  assert.equal(valid.payment.id, 501);
  assert.equal(mapGatewayStatus(valid.payment.status), 'completed');

  assert.throws(() => parseSimulinkPayWebhook('{}'));
  assert.throws(() =>
    parseSimulinkPayWebhook(
      JSON.stringify({
        type: 'payment.succeeded',
        payment: { id: 501, status: 'failed', amount: 650, currency: 'KES' },
      })
    )
  );
  assert.throws(() =>
    parseSimulinkPayWebhook(
      JSON.stringify({
        type: 'payment.succeeded',
        payment: { id: 501, status: 'succeeded', amount: -10, currency: 'KES' },
      })
    )
  );
});
