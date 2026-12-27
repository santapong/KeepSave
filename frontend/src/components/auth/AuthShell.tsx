import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, LockKeyhole, Moon, Sun } from '@/components/icons';
import { HorizonArtwork } from '../cosmic/HorizonArtwork';
import { Brand } from '../cosmic/Brand';
import { useTheme } from '../../hooks/useTheme';
import '../../styles/auth.css';

export function AuthShell({ children, signupScene }: { children: ReactNode; signupScene?: ReactNode }) {
  const { theme, toggle } = useTheme();
  const formID = signupScene ? 'create-account' : 'sign-in';
  const themeLabel = `Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`;
  return <div className={signupScene ? 'ks-auth ks-signup' : 'ks-auth'}>
    <a className="ks-auth-skip" href={`#${formID}`}>Skip to form</a>
    <header className="ks-auth-header">
      <Brand size={36} />
      <div className="ks-auth-header-actions">
        <button type="button" className="ks-auth-theme" onClick={toggle} aria-label={themeLabel} title={themeLabel}>
          {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
        </button>
        <Link to="/" aria-label="Back to KeepSave"><ArrowLeft size={14} /> Back to KeepSave</Link>
      </div>
    </header>
    <div className="ks-auth-body">
      <aside className="ks-auth-story" aria-label="Welcome to KeepSave">
        {signupScene ? <>
          <div className="ks-auth-intro">
            <span className="ks-auth-eyebrow"><span /> GETTING STARTED</span>
            <p className="ks-signup-title">Your secrets,<br /><em>one vault away.</em></p>
            <p>Keep environments separate and choose<br className="ks-auth-desktop-break" /> which tools can read each secret.</p>
          </div>
          {signupScene}
          <div className="ks-signup-features"><span>Scoped API keys</span><span>Revision history</span><span>Self-hostable</span></div>
        </> : <>
          <HorizonArtwork surface="login" />
          <div className="ks-auth-intro">
            <span className="ks-auth-eyebrow"><span /> YOUR WORKSPACE, WITHIN REACH</span>
            <h1>Welcome back<br /><em>to your orbit.</em></h1>
            <p>Your projects and environments,<br className="ks-auth-desktop-break" /> right where you left them.</p>
          </div>
          <div className="ks-auth-story-foot">
            <span>One home for your secrets.</span><span>KEEPSAVE / GARGANTUA</span>
          </div>
        </>}
      </aside>
      <main id={formID} className="ks-auth-main" tabIndex={-1}>
        <div className="ks-auth-form-panel">
          {children}
          <div className="ks-auth-security"><LockKeyhole size={13} /> Your secrets stay encrypted at rest.</div>
        </div>
      </main>
    </div>
  </div>;
}
