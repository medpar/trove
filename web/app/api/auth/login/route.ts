import { signIn } from '@/lib/signin';

/** POST /api/auth/login {password, code?, challenge?} -> session cookie (a new browser also needs a code sent to Telegram, or an API key) */
export const POST = (req: Request) => signIn(req);
