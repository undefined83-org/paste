import type { Identity } from '#lib/server/auth/identity.ts';

declare global {
  namespace App {
    interface Error {
      message: string;
      /**
       * The password card (paste#13): set only when a password-protected
       * paste the visitor may see has not been unlocked. Carries nothing
       * about the paste beyond the id already in the URL.
       */
      locked?: LockedCard;
    }
    interface Locals {
      identity: Identity;
      requestId: string;
      /** Set by account/agents loads on success (Go base.html NavActive == "account"). */
      settingsRailPersistent?: boolean;
      /** Set when the password card is answered: no-store, and Retry-After when rate limited. */
      passwordCard?: { retryAfter?: number };
      /** Burn-after-reading paste revealed in the current POST ?/reveal request (paste#40). */
      revealedPaste?: Record<string, unknown>;
    }
    interface PageState {
      /** The attachment viewer is open: Back closes it (paste#24). */
      viewer?: boolean;
    }
  }

  interface LockedCard {
    id: string;
    shortHost: string;
    /** The password just submitted was wrong. */
    wrong?: boolean;
    /** Too many wrong passwords: seconds until the next attempt is checked. */
    retryAfter?: number;
  }

  /** Node's undici fetch requires `duplex: 'half'` when constructing a Request with a ReadableStream body. */
  interface RequestInit {
    duplex?: 'half';
  }
}

export {};
