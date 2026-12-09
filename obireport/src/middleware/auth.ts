import type { NextFunction, Request, Response } from 'express';
import type { UserRecord } from '../db/types.ts';
import { supabaseAdmin, syncAuthUserProfile } from '../lib/supabase.ts';

export type SupabaseUser = UserRecord;

export interface AuthRequest extends Request {
  user?: SupabaseUser;
}

export interface AuthenticatedRequest extends Request {
  user: SupabaseUser;
}

export function authenticated(
  handler: (req: AuthenticatedRequest, res: Response) => Promise<void> | void
) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = (req as AuthRequest).user;
    if (!user) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    const authenticatedRequest = Object.assign(req, { user }) as AuthenticatedRequest;
    Promise.resolve(handler(authenticatedRequest, res)).catch(next);
  };
}

export const requireAuth = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized: Missing authentication token.' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Unauthorized: Empty authentication token.' });
    return;
  }

  try {
    const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);

    if (error || !user) {
      res.status(401).json({ error: 'Unauthorized: Invalid or expired session token.' });
      return;
    }

    if (!user.email) {
      res.status(403).json({ error: 'Account email is required to access ObiReport.' });
      return;
    }

    (req as AuthRequest).user = await syncAuthUserProfile(user);
    next();
  } catch (error) {
    console.error('Auth verification failed:', error);
    res.status(503).json({ error: 'Authentication service is temporarily unavailable.' });
  }
};