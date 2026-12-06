import React from 'react';
import { createRoot } from 'react-dom/client';
import { AnimatePresence, MotionConfig, motion, useIsPresent, useReducedMotion } from 'motion/react';
import { Icon } from '@/components/icon/Icon';
import { MobileBackButton } from '@/components/layout/MobileConversationPages';
import { BusyDots } from '@/components/chat/message/parts/BusyDots';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { VarinLogo } from '@/components/ui/VarinLogo';
import { resultFromRawValue, scanConnectionImage, type QrScanResult } from '@/apps/mobileQrScan';
import { I18nProvider, useI18nStore } from '@/lib/i18n';
import { CSSVariableGenerator } from '@/lib/theme/cssGenerator';
import dark from '@/lib/theme/themes/varin-dark.json';
import light from '@/lib/theme/themes/varin-light.json';
import type { Theme } from '@/types/theme';
import '@/index.css';
import './preview.css';

const generator = new CSSVariableGenerator();
const theme = document.createElement('style');
theme.textContent = `:root{${generator.generate(light as Theme)}}:root.dark{${generator.generate(dark as Theme)}}`;
document.head.append(theme);
void useI18nStore.getState().setLocale('zh-CN');

type Page = 'welcome' | 'scan' | 'server' | 'connected';
type Destination = { name: string; fail?: boolean };
const sampleName = '书房电脑';
const sampleServer = { address: 'https://varin.example.com', account: 'you', password: 'example' };
const invalidAddress = '请输入有效的服务器地址。';
const ease = [0.22, 1, 0.36, 1] as const;

function PageHeader({ title, back }: { title: string; back: () => void }) {
  const heading = React.useRef<HTMLHeadingElement>(null);
  React.useLayoutEffect(() => heading.current?.focus({ preventScroll: true }), []);
  return <header className="connection-heading">
    <MobileBackButton onClick={back} label="返回" />
    <h1 ref={heading} tabIndex={-1}>{title}</h1>
  </header>;
}

function WelcomePage({ scan, server }: { scan: () => void; server: () => void }) {
  return <>
    <div className="welcome-intro">
      <VarinLogo width={88} height={88} decorative />
      <div>
        <h1>欢迎使用 Varin</h1>
        <p>连接你的电脑或服务器，<br />在手机上继续你的对话和工作。</p>
      </div>
    </div>
    <footer className="connection-actions welcome-actions">
      <Button type="button" onClick={scan}><Icon name="qr-code" />扫码连接</Button>
      <Button type="button" variant="outline" onClick={server}>连接服务器</Button>
    </footer>
  </>;
}

function ScanPage({ back, connect, pending, cancel, error, reportError }: {
  back: () => void;
  connect: (target: Destination) => void;
  pending: Destination | null;
  cancel: () => void;
  error: string;
  reportError: (value: string) => void;
}) {
  const file = React.useRef<HTMLInputElement>(null);
  const [pasteOpen, setPasteOpen] = React.useState(false);
  const [link, setLink] = React.useState('');
  const present = useIsPresent();
  const isPresent = React.useRef(present);
  isPresent.current = present;

  function receive(result: QrScanResult) {
    if (!isPresent.current) return;
    if (result.status === 'pairing' || result.status === 'ok') {
      setPasteOpen(false);
      setLink('');
      connect({ name: result.status === 'pairing' ? result.pairing.label || 'Varin' : result.label || new URL(result.url).hostname });
      return;
    }
    reportError(result.status === 'expired' ? '二维码已过期，请在另一台设备上刷新。' : '未识别到 Varin 连接邀请。');
  }

  return <>
    <PageHeader title="扫码连接" back={back} />
    <div className="scan-view" aria-hidden={pasteOpen && !pending}>
      <AnimatePresence mode="wait" initial={false}>
        {pending ? <motion.div key="pending" className="scan-progress" role="status"
          initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }}>
          <div className="scan-device-icon"><Icon name="computer" /></div>
          <strong>{pending.name}</strong>
          <p>正在连接<BusyDots /></p>
          <Button type="button" variant="ghost" onClick={cancel}>取消</Button>
        </motion.div> : <motion.div key="viewfinder" className="scan-target"
          initial={{ opacity: 0, scale: 0.985 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.985 }}>
          <div className="scan-frame" aria-hidden="true"><i /><i /><i /><i /></div>
          <p>在另一台设备上打开「添加设备」<br />将二维码放在框内</p>
        </motion.div>}
      </AnimatePresence>
    </div>
    {!pending && <footer className="scan-footer">
      {error && !pasteOpen && <p className="connection-error" role="alert">{error}</p>}
      {pasteOpen && <form className="paste-form" onSubmit={(event) => { event.preventDefault(); receive(resultFromRawValue(link)); }}>
        <label htmlFor="pairing-link">连接链接</label>
        <Input id="pairing-link" inputMode="url" value={link} placeholder="varin://…" autoFocus
          onChange={event => { setLink(event.target.value); reportError(''); }} />
        {error && <p className="connection-error" role="alert">{error}</p>}
        <div>
          <Button type="button" variant="ghost" onClick={() => { setPasteOpen(false); reportError(''); }}>取消</Button>
          <Button type="submit" disabled={!link.trim()}>连接</Button>
        </div>
      </form>}
      {!pasteOpen && <div className="scan-tools">
        <input ref={file} type="file" accept="image/*" hidden onChange={async event => {
          const image = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (image) receive(await scanConnectionImage(image));
        }} />
        <Button type="button" size="icon" variant="secondary" className="album-button" aria-label="从相册选择" title="从相册选择"
          onClick={() => file.current?.click()}><Icon name="image" /></Button>
        <Button type="button" variant="ghost" onClick={() => { reportError(''); setPasteOpen(true); }}>粘贴链接</Button>
      </div>}
    </footer>}
  </>;
}

function ServerPage({ back, connect, pending, cancel, error, reportError, fields, onFields }: {
  back: () => void;
  connect: (target: Destination) => void;
  pending: Destination | null;
  cancel: () => void;
  error: string;
  reportError: (value: string) => void;
  fields: typeof sampleServer;
  onFields: (value: typeof sampleServer) => void;
}) {
  const [showPassword, setShowPassword] = React.useState(false);
  const addressInvalid = error === invalidAddress;
  const setField = (key: keyof typeof fields, value: string) => {
    reportError('');
    onFields({ ...fields, [key]: value });
  };
  function submit(event: React.FormEvent) {
    event.preventDefault();
    const value = fields.address.trim();
    try {
      const url = new URL(value.includes('://') ? value : `https://${value}`);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
      connect({ name: url.hostname, fail: fields.password === 'wrong' });
    } catch {
      reportError(invalidAddress);
    }
  }

  return <>
    <PageHeader title="连接服务器" back={back} />
    <form className="server-form" onSubmit={submit}>
      <div className="server-fields">
        <label htmlFor="server-address">服务器地址</label>
        <Input id="server-address" inputMode="url" value={fields.address} placeholder="https://varin.example.com"
          aria-invalid={addressInvalid} aria-describedby={addressInvalid ? 'server-address-error' : undefined}
          disabled={Boolean(pending)} onChange={event => setField('address', event.target.value)} />
        {addressInvalid && <p className="connection-error" id="server-address-error" role="alert">{error}</p>}
        <label htmlFor="server-account">账号 <span>可选</span></label>
        <Input id="server-account" autoComplete="username" value={fields.account} disabled={Boolean(pending)}
          onChange={event => setField('account', event.target.value)} />
        <label htmlFor="server-password">密码</label>
        <div className="password-field">
          <Input id="server-password" type={showPassword ? 'text' : 'password'} value={fields.password}
            disabled={Boolean(pending)} autoComplete="off" onChange={event => setField('password', event.target.value)} />
          <Button type="button" variant="ghost" size="icon" aria-label={showPassword ? '隐藏密码' : '显示密码'}
            onClick={() => setShowPassword(value => !value)}><Icon name={showPassword ? 'eye-off' : 'eye'} /></Button>
        </div>
        {error && !addressInvalid && <p className="connection-error" role="alert">{error}</p>}
      </div>
      <footer className="connection-actions">
        <Button type="submit" disabled={!fields.address.trim() || Boolean(pending)}>
          {pending ? <>正在连接<BusyDots /></> : '连接'}
        </Button>
        {pending && <Button type="button" variant="ghost" onClick={cancel}>取消</Button>}
      </footer>
    </form>
  </>;
}

function ConnectedPage({ name }: { name: string }) {
  return <>
    <header className="connected-heading"><VarinLogo width={24} height={24} decorative /><h1>Varin</h1></header>
    <div className="connected-chat"><VarinLogo width={34} height={34} decorative /><p>和 Varin 聊点什么</p></div>
    <footer className="connected-footer">
      <div className="connected-composer">描述你想做的事…</div>
      <span role="status" title={name}>已连接 · {name}</span>
    </footer>
  </>;
}

function Screen({ page, direction, children }: { page: Page; direction: number; children: React.ReactNode }) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const travel = reduced ? 0 : 22;
  return <motion.section className={`connection-screen ${page}-screen`} inert={!present}
    custom={direction} initial="enter" animate="show" exit="leave"
    variants={{ enter: (sign: number) => ({ opacity: 0, x: travel * sign }), show: { opacity: 1, x: 0 },
      leave: (sign: number) => ({ opacity: 0, x: -travel * sign / 2 }) }}
    transition={{ duration: reduced ? 0 : 0.25, ease }}>
    {children}
  </motion.section>;
}

function Preview() {
  const [page, setPage] = React.useState<Page>('welcome');
  const [back, setBack] = React.useState(false);
  const [isDark, setDark] = React.useState(true);
  const [pending, setPending] = React.useState<Destination | null>(null);
  const [connected, setConnected] = React.useState(sampleName);
  const [fields, setFields] = React.useState({ address: '', account: '', password: '' });
  const [error, setError] = React.useState('');
  const direction = back ? -1 : 1;

  React.useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
  }, [isDark]);

  React.useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => {
      setPending(null);
      if (pending.fail) {
        setError('登录失败，请检查账号和密码。');
        return;
      }
      setConnected(pending.name);
      setBack(false);
      setPage('connected');
    }, page === 'scan' ? 1450 : 850);
    return () => window.clearTimeout(timer);
  }, [page, pending]);

  const navigate = (next: Page) => {
    setError('');
    setPending(null);
    setBack(next === 'welcome');
    setPage(next);
  };
  const connect = (destination: Destination) => {
    setError('');
    setPending(destination);
  };
  const pageProps = { back: () => navigate('welcome'), pending, connect, cancel: () => setPending(null), error, reportError: setError };

  return <main className="connection-studio">
    <div className="preview-toolbar" aria-label="设计预览控件">
      <Button type="button" variant="outline" size="sm" onClick={() => setDark(value => !value)}>
        <Icon name="moon" />{isDark ? '浅色' : '深色'}
      </Button>
      {page === 'scan' && <Button type="button" variant="outline" size="sm" disabled={Boolean(pending)}
        onClick={() => connect({ name: sampleName })}>模拟识别</Button>}
      {page === 'server' && <Button type="button" variant="outline" size="sm" disabled={Boolean(pending)}
        onClick={() => { setFields(sampleServer); setError(''); }}>填入示例</Button>}
      {page === 'connected' && <Button type="button" variant="outline" size="sm" onClick={() => navigate('welcome')}>重新体验</Button>}
    </div>
    <div className="preview-phone">
      <AnimatePresence initial={false} custom={direction} mode="sync">
        <Screen key={page} page={page} direction={direction}>
          {page === 'welcome' && <WelcomePage scan={() => navigate('scan')} server={() => navigate('server')} />}
          {page === 'scan' && <ScanPage {...pageProps} />}
          {page === 'server' && <ServerPage {...pageProps} fields={fields} onFields={setFields} />}
          {page === 'connected' && <ConnectedPage name={connected} />}
        </Screen>
      </AnimatePresence>
    </div>
  </main>;
}

createRoot(document.getElementById('root')!).render(
  <I18nProvider><MotionConfig reducedMotion="user"><Preview /></MotionConfig></I18nProvider>,
);
