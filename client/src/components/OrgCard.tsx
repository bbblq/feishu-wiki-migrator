import { useEffect, useState } from 'react';
import type { Brand, IdentityMode, OrgConfig, WikiSpace } from '../../../shared/types';
import { api, type OrgAuthStatusResponse, type OrgSide } from '../api';

interface OrgCardProps {
  side: OrgSide;
  stepNum: '01' | '02';
  kicker: string;
  title: string;
  description: string;
  variant: 'dark' | 'light';
  org: OrgConfig;
  wikiInput: string;
  wikiInputLabel: string;
  wikiInputPlaceholder: string;
  onWikiInputChange: (value: string) => void;
  onConfigSaved: () => Promise<void>;
  onAuthChanged: (verified: boolean) => void;
}

export function OrgCard({
  side,
  stepNum,
  kicker,
  title,
  description,
  variant,
  org,
  wikiInput,
  wikiInputLabel,
  wikiInputPlaceholder,
  onWikiInputChange,
  onConfigSaved,
  onAuthChanged,
}: OrgCardProps) {
  const [brand, setBrand] = useState<Brand>(org.brand);
  const [identityMode, setIdentityMode] = useState<IdentityMode>(org.identityMode);
  const [appId, setAppId] = useState(org.appId);
  const [appSecret, setAppSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [authLoading, setAuthLoading] = useState(false);
  const [authStatus, setAuthStatus] = useState<OrgAuthStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [spaces, setSpaces] = useState<WikiSpace[] | null>(null);
  const [loadingSpaces, setLoadingSpaces] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 2000);
  };

  useEffect(() => {
    setBrand(org.brand);
    setIdentityMode(org.identityMode);
    setAppId(org.appId);
  }, [org.brand, org.identityMode, org.appId]);

  const refreshStatus = async (autoOpenAuth = false): Promise<OrgAuthStatusResponse | null> => {
    try {
      const res = await api.getAuthStatus(side);
      setAuthStatus(res);
      onAuthChanged(res.verified);

      if (autoOpenAuth && !res.verified) {
        // Missing app scopes in developer console -> open scope-apply page immediately!
        const scopeUrl = res.errorDetails?.batchApplyUrl || res.errorDetails?.consoleUrl;
        if (res.identityMode === 'bot' && scopeUrl) {
          window.open(scopeUrl, '_blank', 'noopener,noreferrer');
        } else if (res.identityMode === 'user') {
          // User mode not logged in yet -> immediately generate QR & open OAuth page!
          await triggerQrAuth(true);
        }
      }
      return res;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      onAuthChanged(false);
      return null;
    }
  };

  useEffect(() => {
    if (org.configured) {
      void refreshStatus();
    } else {
      setAuthStatus(null);
      onAuthChanged(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [org.configured, org.identityMode, org.appId]);

  // Poll while QR OAuth session is pending
  useEffect(() => {
    if (authStatus?.session?.status !== 'pending') return;
    const timer = window.setInterval(() => {
      void refreshStatus();
    }, 2000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authStatus?.session?.status]);

  const handleSave = async () => {
    setError(null);
    if (!appId.trim()) {
      setError('请填写 App ID');
      return;
    }
    if (!org.configured && !appSecret.trim()) {
      setError('首次配置请填写 App Secret（密钥直接写入 lark-cli Profile，不落盘到明文配置）');
      return;
    }
    setSaving(true);
    try {
      await api.configureOrg(side, {
        brand,
        appId: appId.trim(),
        appSecret: appSecret.trim() || undefined,
        identityMode,
      });
      setAppSecret('');
      await onConfigSaved();
      await refreshStatus(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const triggerQrAuth = async (autoOpenWindow = true) => {
    setError(null);
    setAuthLoading(true);
    try {
      const { session } = await api.startAuth(side);
      setAuthStatus((prev) =>
        prev
          ? { ...prev, identityMode: 'user', session }
          : {
              ok: true,
              side,
              configured: true,
              identityMode: 'user',
              verified: false,
              session,
            },
      );
      if (autoOpenWindow && session.verificationUrl) {
        window.open(session.verificationUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthLoading(false);
    }
  };

  const handleSwitchIdentity = async (nextMode: IdentityMode) => {
    setIdentityMode(nextMode);
    setSpaces(null);
    setError(null);
    if (org.configured && appId.trim()) {
      try {
        await api.configureOrg(side, {
          brand,
          appId: appId.trim(),
          identityMode: nextMode,
        });
        await onConfigSaved();
        await refreshStatus(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleStartQr = () => triggerQrAuth(true);

  const handleLogout = async () => {
    setError(null);
    try {
      await api.logoutAuth(side);
      await refreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLoadSpaces = async () => {
    setError(null);
    if (!isVerified && identityMode === 'user') {
      await triggerQrAuth(true);
      return;
    }
    if (!isVerified && identityMode === 'bot') {
      const scopeUrl = authStatus?.errorDetails?.batchApplyUrl || authStatus?.errorDetails?.consoleUrl;
      if (scopeUrl) window.open(scopeUrl, '_blank', 'noopener,noreferrer');
      setError('当前 Bot 缺少知识库权限，已为你打开飞书开发者后台权限申请页，开通并发布版本后再点检测连通性。');
      return;
    }
    setLoadingSpaces(true);
    try {
      const res = await api.listSpaces(side);
      setSpaces(res.spaces);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/need_user_authorization/i.test(msg)) {
        await triggerQrAuth(true);
      } else {
        setError(msg);
      }
    } finally {
      setLoadingSpaces(false);
    }
  };

  const isVerified = Boolean(authStatus?.verified);
  const session = authStatus?.session;

  return (
    <section className={`card ${variant === 'dark' ? 'card-dark' : 'card-light'}`}>
      <div className="card-header">
        <div className="step-num">{stepNum}</div>
        <div>
          <div className="step-kicker">{kicker}</div>
          <h2 className="card-title">{title}</h2>
        </div>
      </div>

      <p className="card-desc">{description}</p>

      {/* Brand + Identity Mode */}
      <div className="field-grid">
        <div className="field">
          <label>平台 BRAND</label>
          <div className="seg-group">
            <button
              type="button"
              className={`seg-btn ${brand === 'feishu' ? 'active' : ''}`}
              onClick={() => setBrand('feishu')}
            >
              飞书 Feishu
            </button>
            <button
              type="button"
              className={`seg-btn ${brand === 'lark' ? 'active' : ''}`}
              onClick={() => setBrand('lark')}
            >
              Lark 国际
            </button>
          </div>
        </div>

        <div className="field">
          <label>授权身份 IDENTITY</label>
          <div className="seg-group">
            <button
              type="button"
              className={`seg-btn ${identityMode === 'user' ? 'active' : ''}`}
              onClick={() => void handleSwitchIdentity('user')}
            >
              扫码 User
            </button>
            <button
              type="button"
              className={`seg-btn ${identityMode === 'bot' ? 'active' : ''}`}
              onClick={() => void handleSwitchIdentity('bot')}
            >
              纯 Bot
            </button>
          </div>
        </div>
      </div>

      {/* AppID + AppSecret */}
      <div className="field-grid">
        <div className="field">
          <label>APP ID</label>
          <input
            className="input"
            value={appId}
            onChange={(e) => setAppId(e.target.value)}
            placeholder="cli_a1b2c3d4e5f6..."
            autoComplete="off"
          />
        </div>
        <div className="field">
          <label>APP SECRET {org.configured ? '（已配置，留空保持不变）' : ''}</label>
          <input
            className="input"
            type="password"
            value={appSecret}
            onChange={(e) => setAppSecret(e.target.value)}
            placeholder={org.configured ? '••••••••••••' : '输入自建应用 App Secret'}
            autoComplete="new-password"
          />
        </div>
      </div>

      <div className="input-row">
        <button type="button" className="btn btn-primary" onClick={handleSave} disabled={saving}>
          {saving ? '保存中...' : org.configured ? '更新凭证与模式' : '保存并初始化 Profile'}
        </button>
        {org.configured && (
          <button type="button" className="btn btn-secondary" onClick={() => void refreshStatus(true)}>
            检测连通性
          </button>
        )}
      </div>

      {/* Auth Status & QR Panel */}
      <div className="auth-box">
        <div className="auth-top">
          <div className="auth-label">
            <span
              className={`status-sq ${
                isVerified ? 'ok' : session?.status === 'pending' ? 'pending-auth' : ''
              }`}
            />
            <span>
              {!org.configured
                ? '尚未初始化 Profile'
                : isVerified
                  ? identityMode === 'user'
                    ? `已授权 USER${authStatus?.authState?.userName ? ` · ${authStatus.authState.userName}` : ''}`
                    : `BOT 凭证就绪 · 可见 ${authStatus?.botSpaceCount ?? 0} 个空间`
                  : session?.status === 'pending'
                    ? '等待飞书扫码确认授权...'
                    : identityMode === 'user'
                      ? '待扫码完成 User OAuth 授权'
                      : 'Bot 校验未通过，请核对后台权限'}
            </span>
          </div>

          <div style={{ display: 'flex', gap: 6 }}>
            {org.configured && identityMode === 'user' && (
              <button
                type="button"
                className={!isVerified ? 'btn btn-primary' : 'mini-btn'}
                style={!isVerified ? { height: 32, padding: '0 12px', fontSize: 12 } : undefined}
                onClick={handleStartQr}
                disabled={authLoading}
              >
                {authLoading ? '生成中...' : isVerified ? '重新扫码' : '立即扫码授权'}
              </button>
            )}
            {org.configured && identityMode === 'user' && isVerified && (
              <button type="button" className="mini-btn" onClick={handleLogout}>
                注销
              </button>
            )}
          </div>
        </div>

        {authStatus?.authState?.refreshTokenIssued === false && (
          <div className="error-line">
            提示：当前应用未开启「刷新 user_access_token」，Token 约 2 小时后过期，大批量迁移建议在开发者后台开启。
          </div>
        )}

        {session?.status === 'pending' && session.qrDataUrl && (
          <div className="qr-panel">
            <img className="qr-img" src={session.qrDataUrl} alt="飞书授权二维码" />
            <div className="qr-info">
              <div>
                请用<strong>{side === 'source' ? '组织 A' : '组织 B'}</strong>的飞书扫码，或复制链接到无痕/另一个浏览器打开授权：
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ height: 32, padding: '0 12px', fontSize: 12 }}
                  onClick={() => session.verificationUrl && void copyText('oauth', session.verificationUrl)}
                >
                  {copiedKey === 'oauth' ? '已复制授权链接 ✓' : '复制授权链接（去无痕/另一浏览器打开）'}
                </button>
                <a
                  className="btn btn-secondary"
                  style={{ height: 32, padding: '0 12px', fontSize: 12, textDecoration: 'none' }}
                  href={session.verificationUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  当前浏览器打开 →
                </a>
              </div>
              <a
                className="qr-link"
                href={session.verificationUrl}
                target="_blank"
                rel="noreferrer"
              >
                {session.verificationUrl}
              </a>
              <div className="hint-line">确认后本区域将自动变为已授权状态。</div>
            </div>
          </div>
        )}

        {(error || authStatus?.error) && (
          <div className="error-line">
            <div>{error || authStatus?.error}</div>
            {(authStatus?.errorDetails?.consoleUrl || authStatus?.errorDetails?.batchApplyUrl) && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                {authStatus?.errorDetails?.batchApplyUrl && (
                  <>
                    <a
                      className="btn btn-primary"
                      style={{ height: 34, padding: '0 12px', fontSize: 12, textDecoration: 'none' }}
                      href={authStatus.errorDetails.batchApplyUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      一键开通迁移全部权限 →
                    </a>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ height: 34, padding: '0 12px', fontSize: 12 }}
                      onClick={() =>
                        authStatus.errorDetails?.batchApplyUrl &&
                        void copyText('batch-scope', authStatus.errorDetails.batchApplyUrl)
                      }
                    >
                      {copiedKey === 'batch-scope' ? '已复制 ✓' : '复制全部权限链接'}
                    </button>
                  </>
                )}
                {authStatus?.errorDetails?.consoleUrl && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ height: 34, padding: '0 12px', fontSize: 12 }}
                    onClick={() =>
                      authStatus.errorDetails?.consoleUrl &&
                      void copyText('cur-scope', authStatus.errorDetails.consoleUrl)
                    }
                  >
                    {copiedKey === 'cur-scope' ? '已复制 ✓' : '复制缺失权限链接'}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {org.configured && authStatus?.batchApplyUrl && !authStatus?.error && identityMode === 'user' && !isVerified && (
          <div className="hint-line" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span>如扫码提示应用权限不足：</span>
            <a className="qr-link" href={authStatus.batchApplyUrl} target="_blank" rel="noreferrer">
              打开后台开通权限 →
            </a>
            <button
              type="button"
              className="mini-btn"
              onClick={() => authStatus.batchApplyUrl && void copyText('user-batch', authStatus.batchApplyUrl)}
            >
              {copiedKey === 'user-batch' ? '已复制 ✓' : '复制后台权限链接'}
            </button>
          </div>
        )}
      </div>

      <div className="divider-line" />

      {/* Wiki URL / Space Selector */}
      <div className="field">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <label>{wikiInputLabel}</label>
          <button
            type="button"
            className="mini-btn"
            onClick={handleLoadSpaces}
            disabled={!org.configured || loadingSpaces}
            title={!isVerified && identityMode === 'user' ? '请先点击上方「立即扫码授权」' : undefined}
          >
            {loadingSpaces ? '读取中...' : !isVerified && identityMode === 'user' ? '需先扫码授权' : '从空间列表选择'}
          </button>
        </div>
        <input
          className="input"
          value={wikiInput}
          onChange={(e) => onWikiInputChange(e.target.value)}
          placeholder={wikiInputPlaceholder}
        />
        {spaces && (
          <select
            className="select"
            style={{ marginTop: 6 }}
            value=""
            onChange={(e) => {
              if (e.target.value) onWikiInputChange(e.target.value);
            }}
          >
            <option value="">— 选择一个知识空间（共 {spaces.length} 个）—</option>
            {identityMode === 'user' && (
              <option value="my_library">个人知识库 (my_library)</option>
            )}
            {spaces.map((sp) => (
              <option key={sp.spaceId} value={sp.spaceId}>
                {sp.name || sp.spaceId} ({sp.spaceId})
              </option>
            ))}
          </select>
        )}
      </div>
    </section>
  );
}
