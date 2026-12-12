import { code128bEncode, qrMatrix } from '../lib/codes.js';

// Logo: test tube with droplets (matches prototype header mark)
export function Logo({ size = 30 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden>
      <path d="M14 6h20M18 6v22.5L9.6 40a4 4 0 0 0 3.5 6h21.8a4 4 0 0 0 3.5-6L30 28.5V6" stroke="#0F766E" strokeWidth="3.2" strokeLinecap="round"/>
      <path d="M25 14c2.4 3 3.6 4.9 3.6 6.7a3.6 3.6 0 1 1-7.2 0c0-1.8 1.2-3.7 3.6-6.7Z" fill="#0F766E"/>
      <circle cx="20" cy="31" r="2.1" fill="#0F766E"/><circle cx="28.5" cy="35" r="1.6" fill="#0F766E"/>
    </svg>
  );
}

// Hero tube illustration — drawn to mirror the prototype (blue cap, blood fill, barcode label)
export function TubeArt({ id = 'BC-00412' }) {
  const bars = code128bEncode(id).rects; // real Code128-B on the tube label
  const bw = code128bEncode(id).width;
  return (
    <svg viewBox="0 0 180 320" className="tube-art" role="img" aria-label={`Sample tube ${id}`}>
      <defs><linearGradient id="glass" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stopColor="#dbeafe"/><stop offset=".5" stopColor="#ffffff"/><stop offset="1" stopColor="#cbd5e1"/>
      </linearGradient></defs>
      <rect x="52" y="10" width="76" height="18" rx="6" fill="#2f6f9f"/>
      <rect x="52" y="28" width="76" height="34" rx="7" fill="#4a90c2"/>
      {[62,74,86,98,110].map(x => <line key={x} x1={x} y1="31" x2={x} y2="59" stroke="#2f6f9f" strokeWidth="3"/>)}
      <rect x="58" y="62" width="64" height="228" rx="30" fill="url(#glass)" stroke="#94a3b8" strokeWidth="2"/>
      <path d="M60 150h60v108a28 28 0 0 1-56 0Z" fill="#c2413a" opacity=".92"/>
      <rect x="63" y="126" width="54" height="108" rx="6" fill="#ffffff" stroke="#cbd5e1"/>
      <rect x="69" y="68" width="6" height="204" rx="3" fill="#ffffff" opacity=".4"/>
      <g fill="#0f1e2e" transform={`translate(68 138) scale(${44 / bw} 1)`}>
        {bars.map((b,i) => <rect key={i} x={b.x} y="0" width={b.w} height="50"/>)}
      </g>
      <text x="90" y="206" textAnchor="middle" fontSize="9.5" fontWeight="700" fill="#334155" transform="rotate(-90 90 206)">{`ID:${id}`}</text>
    </svg>
  );
}

// Real QR code (bundled qrcode-generator, EC-M) with 2-module quiet zone —
// scannable by any phone camera. Payload is the signed handoff JSON (see codes.js).
export function RealQR({ payload, size = 92, label }) {
  const { count, isDark } = qrMatrix(payload);
  const cells = [];
  for (let r = 0; r < count; r++) for (let c = 0; c < count; c++)
    if (isDark(r, c)) cells.push(<rect key={`${r}-${c}`} x={c} y={r} width="1" height="1"/>);
  return (
    <svg viewBox={`-4 -4 ${count + 8} ${count + 8}`} width={size} height={size} className="real-qr" role="img" shapeRendering="crispEdges"
      aria-label={label || `QR code: ${payload}`} data-payload={payload} style={{ background:'#fff', display:'block' }}>
      <g fill="#0F172A" shapeRendering="crispEdges">{cells}</g>
    </svg>
  );
}

// Real Code-128B barcode (any standard scanner reads the exact specimen ID),
// with the standard 10-module quiet zone on both sides.
export function RealBarcode({ text, height = 44 }) {
  const enc = code128bEncode(text);
  const q = 10, totalW = enc.width + q * 2;
  return (
    <svg viewBox={`0 0 ${totalW} ${height}`} className="real-barcode" role="img"
      aria-label={`Code128 barcode ${text}`} data-text={text}
      style={{ width:'100%', maxWidth:260, height:'auto', display:'block', background:'#fff' }}
      preserveAspectRatio="none">
      <g fill="#0F172A">{enc.rects.map((r,i) => <rect key={i} x={r.x + q} y="0" width={r.w} height={height}/>)}</g>
    </svg>
  );
}

// Minimal stroke icons (24px grid)
const Icon = ({ children, size=26 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="#0F766E" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);
export const IconScan = p => <Icon {...p}><path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M7 8v8M10.5 8v8M13.5 8v8M17 8v8"/></Icon>;
export const IconHandshake = p => <Icon {...p}><path d="M11 17.5 2.5 9a1.5 1.5 0 0 1 2.1-2.1L11 13l6.4-6.1a1.5 1.5 0 1 1 2.1 2.1L12 16"/><path d="m11 13 2.5 2.5a1.8 1.8 0 0 0 2.5 0l3-3M8.5 13.5 11 16"/><path d="m14 20 2-2M5 21l-1.2-3.5"/></Icon>;
export const IconLink = p => <Icon {...p}><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></Icon>;
export const IconShield = p => <Icon {...p}><path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10Z"/><rect x="9" y="10" width="6" height="5" rx="1"/><path d="M10.5 10V8a1.5 1.5 0 0 1 3 0v2"/></Icon>;
export const IconThermo = p => <Icon {...p}><path d="M14 4a2 2 0 0 0-4 0v9.3a4.5 4.5 0 1 0 4 0Z"/><circle cx="12" cy="18" r="1.6" fill="#0F766E"/><path d="M12 18V7"/></Icon>;
export const IconCheck = p => <Icon {...p}><circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.6-5"/></Icon>;
export const IconWifiOff = p => <Icon {...p}><path d="m2 2 20 20M8.5 16.5a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 3.2-2.2M12 20h.01M19 12.9a10 10 0 0 0-4.4-2.8"/></Icon>;
