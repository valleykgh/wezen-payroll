import {checkMicrosoftSession} from '../services/microsoftRuntime.js';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';

type AppRole = 'PROFESSIONAL' | 'FACILITY_ADMIN' | 'FACILITY_STAFF' | 'INTERNAL_ADMIN';

export type AuthUser = {
  userId: string;
  microsoftIdentityId?: string;
  microsoftIdentityVersion?: string;
  role: AppRole;
};

export type AuthedRequest = Request & {
  authUser?: AuthUser;
};

const AUTH_COOKIE_NAME = 'wezen_auth';

function getToken(req: Request) {
  const authHeader = String(req.headers.authorization || '');

  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }

  return req.cookies?.[process.env.AUTH_COOKIE_NAME || AUTH_COOKIE_NAME] || '';
}

export function readAuthUser(req: Request): AuthUser | null {
  try {
    const token = getToken(req);

    if (!token) return null;

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      throw new Error('JWT_SECRET is not configured');
    }

    const decoded = jwt.verify(token, secret) as AuthUser;

    if((decoded as any)?.purpose)return null;
    if (!decoded?.userId || !decoded?.role) {
      return null;
    }

    return {
      userId: decoded.userId,
      role: decoded.role,
      microsoftIdentityId:decoded.microsoftIdentityId,
      microsoftIdentityVersion:decoded.microsoftIdentityVersion,
    };
  } catch {
    return null;
  }
}

async function currentAuthUser(req:Request):Promise<AuthUser|null>{const user=readAuthUser(req);if(!user?.microsoftIdentityId)return user;const binding=await checkMicrosoftSession(user.microsoftIdentityId,user.microsoftIdentityVersion||'',user.userId);return binding?{...user,role:binding.role as AppRole}:null;}
export async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const authUser = await currentAuthUser(req);

  if (!authUser) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  req.authUser = authUser;
  next();
}

export function requireRole(...roles: AppRole[]) {
  return async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const authUser = await currentAuthUser(req);

    if (!authUser) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!roles.includes(authUser.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    req.authUser = authUser;
    next();
  };
}
