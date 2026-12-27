import { useState } from 'react';
import { EventHorizon } from './EventHorizon';
import '../../styles/horizon.css';

// Presentation only. There is no URL prop, vault state, pointer tracking,
// live security indicator or dependency on authenticated application code.
const surfaces = {
  landing: 'ks-hero-art',
  login: 'ks-auth-art',
  projects: 'ks-project-horizon',
  register: 'ks-register-horizon',
};

export function HorizonArtwork({ surface }: { surface: keyof typeof surfaces }) {
  const [failed, setFailed] = useState(false);
  return (
    <div className={`ks-horizon-art ${surfaces[surface]}`} aria-hidden="true">
      {failed ? <div className="ks-art-fallback"><EventHorizon size={540} /></div> : <>
        <img src="/images/gargantua-horizon.webp" width="1536" height="1024" alt=""
          draggable={false} decoding="async" referrerPolicy="no-referrer"
          fetchPriority="high" onError={() => setFailed(true)} />
        <svg className="ks-horizon-routes" viewBox="0 0 1536 1024" fill="none"
          preserveAspectRatio={surface === 'login' ? 'xMidYMid meet' : 'xMidYMid slice'} focusable="false">
          {/* The two arcs follow the local 1536×1024 artwork. A short light
              pass follows the front arc once, then the entire scene is still. */}
          <g strokeLinecap="round">
            <path d="M432 553 C688 677 1314 663 1519 476" stroke="#f2cd93" strokeWidth="1.5" opacity=".42" />
            <path d="M564 451 C836 243 1240 185 1534 339" stroke="#e4b578" strokeWidth="1.5" strokeDasharray="3 12" opacity=".58" />
            <path className="ks-horizon-trace" pathLength="100" d="M432 553 C688 677 1314 663 1519 476"
              stroke="#fff0c3" strokeWidth="4" strokeDasharray="4 96" strokeDashoffset="-69" />
            <circle cx="704" cy="618" r="5" fill="#ffdc99" />
          </g>
          <g transform="translate(1120 406)" stroke="#ffda96" strokeLinecap="round" strokeLinejoin="round">
            <circle r="64" opacity=".24" strokeWidth="1.5" strokeDasharray="2 8" />
            <path d="M0 -43 Q17 -31 36 -28 V-3 Q36 25 0 43 Q-36 25 -36 -3 V-28 Q-17 -31 0 -43Z"
              fill="#17130f" fillOpacity=".62" strokeWidth="3.5" />
            <path d="M-11 -6 V-12 A11 11 0 0 1 11 -12 V-6" strokeWidth="4" />
            <rect x="-17" y="-6" width="34" height="25" rx="6" fill="#ffda96" stroke="none" />
            <path d="M0 4 V10" stroke="#342413" strokeWidth="5" />
          </g>
        </svg>
      </>}
    </div>
  );
}
