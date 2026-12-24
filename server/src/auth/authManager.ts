/**
 * Manages OAuth Device Flow sessions for Org A (source) and Org B (target).
 *
 * When the frontend starts login:
 *  1. Runs `auth login --no-wait --json` to get `verificationUrl` + `deviceCode`.
 *  2. Generates a crisp QR Code Data URL using `qrcode`.
 *  3. Starts background `auth login --device-code <code > --json` polling so
 *     the UI automatically detects completion without manual CLI steps.
 */

import QRCode from 'qrcode';
import type { AuthState } from '../../../shared/types';
import { LarkCliAdapter, LarkCliError } from '../lark/cliAdapter';
import type { OrgSide } from '../store/configStore';

export interface AuthSessionSnapshot {
  side: OrgSide;
  status: 'idle' | 'pending' | 'authorized' | 'failed';
  deviceCode?: string;
  verificationUrl?: string;
  qrDataUrl?: string;
  authState?: AuthState;
  error?: string;
  startedAt?: string;
  updatedAt: string;
}

export class AuthSessionManager {
  private readonly sessions = new Map<OrgSide, AuthSessionSnapshot>();

  getSession(side: OrgSide): AuthSessionSnapshot {
    return (
      this.sessions.get(side) ?? {
        side,
        status: 'idle',
        updatedAt: new Date().toISOString(),
      }
    );
  }

  clearSession(side: OrgSide): void {
    this.sessions.delete(side);
  }

  async startDeviceFlow(side: OrgSide, adapter: LarkCliAdapter): Promise<AuthSessionSnapshot> {
    const started = await adapter.authStart();
    if (!started.verificationUrl || !started.deviceCode) {
      throw new Error('lark-cli auth login 未返回 verification_url 或 device_code');
    }

    const qrDataUrl = await QRCode.toDataURL(started.verificationUrl, {
      margin: 1,
      width: 240,
      color: {
        dark: '#1C1C1A',
        light: '#F7F6F2',
      },
    });

    const now = new Date().toISOString();
    const session: AuthSessionSnapshot = {
      side,
      status: 'pending',
      deviceCode: started.deviceCode,
      verificationUrl: started.verificationUrl,
      qrDataUrl,
      startedAt: now,
      updatedAt: now,
    };
    this.sessions.set(side, session);

    // Background poller: resolves automatically once the user approves in Feishu
    void this.pollCompletion(side, started.deviceCode, adapter);

    return session;
  }

  private async pollCompletion(
    side: OrgSide,
    deviceCode: string,
    adapter: LarkCliAdapter,
  ): Promise<void> {
    try {
      const authState = await adapter.authComplete(deviceCode);
      const current = this.sessions.get(side);
      // Ignore if superseded by a newer login attempt
      if (!current || current.deviceCode !== deviceCode) return;

      this.sessions.set(side, {
        ...current,
        status: 'authorized',
        authState,
        error: undefined,
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      const current = this.sessions.get(side);
      if (!current || current.deviceCode !== deviceCode) return;

      const msg = err instanceof LarkCliError
        ? [err.message, err.hint].filter(Boolean).join(' | ')
        : err instanceof Error
          ? err.message
          : String(err);

      this.sessions.set(side, {
        ...current,
        status: 'failed',
        error: msg,
        updatedAt: new Date().toISOString(),
      });
    }
  }
}
