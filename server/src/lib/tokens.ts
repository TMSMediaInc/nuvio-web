import { SignJWT, jwtVerify } from "jose";

export type TokenType = "session" | "access" | "refresh";

export interface TokenClaims {
  typ: TokenType;
  gen: number;
  sub: string;
  sid: string;
  exp: number;
  iat: number;
}

const SUBJECT = "family";

export class TokenService {
  private readonly key: Uint8Array;

  constructor(secret: string) {
    this.key = new TextEncoder().encode(secret);
  }

  async sign(type: TokenType, ttlSeconds: number, generation: number, sessionId: string) {
    return new SignJWT({ typ: type, gen: generation, sid: sessionId })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(SUBJECT)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + Math.floor(ttlSeconds))
      .sign(this.key);
  }

  async verify(
    token: string,
    expected: TokenType,
    generation: number
  ): Promise<TokenClaims | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ["HS256"],
        subject: SUBJECT
      });
      if (payload.typ !== expected || Number(payload.gen) !== generation) {
        return null;
      }
      return payload as unknown as TokenClaims;
    } catch (_) {
      return null;
    }
  }
}

export function newSessionId(): string {
  return crypto.randomUUID();
}
