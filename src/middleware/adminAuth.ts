import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';

/** Constant-time comparison for the admin key. */
export function keysMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Admin API key gate.
 *
 * - Development/test with no key configured: open (zero-config local simulator).
 * - Production with no key configured: fail CLOSED (503) rather than exposing
 *   every merchant, payment, and WhatsApp channel to the internet.
 * - Key may be supplied via `x-admin-key` or `Authorization: Bearer <key>`.
 */
export function adminKeyAuth(req: Request, res: Response, next: NextFunction): void {
  if (!config.adminApiKey) {
    if (config.isProduction) {
      res
        .status(503)
        .json({ error: 'ADMIN_API_KEY is not configured on the server. Set it in the environment.' });
      return;
    }
    next();
    return;
  }

  const headerKey =
    req.header('x-admin-key') ||
    req.header('authorization')?.replace(/^Bearer\s+/i, '') ||
    '';

  if (!keysMatch(headerKey, config.adminApiKey)) {
    res.status(401).json({ error: 'Unauthorized: invalid admin key' });
    return;
  }
  next();
}
