// SalonDesk app icon: one SVG template used for the default PNGs (rendered at build time)
// and for each shop's own icon (rendered in the owner's browser from brand colour + logo).
(function () {
  const h2r = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const r2h = (r) => '#' + r.map((x) => Math.round(Math.max(0, Math.min(255, x))).toString(16).padStart(2, '0')).join('');
  const mix = (a, b, t) => r2h(h2r(a).map((v, i) => v + (h2r(b)[i] - v) * t));
  const lum = (h) => { const [r, g, b] = h2r(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };

  // one half of the scissors, drawn pointing straight up from the pivot (0,0)
  const half = (ink) => `
    <path d="M-13 8 C-14 -58 -7 -118 0 -160 C8 -118 17 -58 15 8 Z" fill="${ink}"/>
    <path d="M-9 6 L9 6 L11 78 L-11 78 Z" fill="${ink}"/>
    <circle cx="0" cy="118" r="38" fill="none" stroke="${ink}" stroke-width="16"/>`;
  const sparkle = (x, y, s, fill, op) =>
    `<path transform="translate(${x} ${y}) scale(${s / 10})" d="M0 -10 C1.2 -2.6 2.6 -1.2 10 0 C2.6 1.2 1.2 2.6 0 10 C-1.2 2.6 -2.6 1.2 -10 0 C-2.6 -1.2 -1.2 -2.6 0 -10 Z" fill="${fill}" opacity="${op}"/>`;

  // brand: #rrggbb · logo: data: URL or '' · rounded: true for a rounded-square favicon, false for full-bleed
  window.salonIconSvg = function ({ brand = '#7a3e48', logo = '', rounded = false, size = 512, pad = 1 } = {}) {
    if (!/^#[0-9a-f]{6}$/i.test(brand)) brand = '#7a3e48';
    const light = lum(brand) > 0.45;
    const c1 = light ? mix(brand, '#ffffff', 0.1) : mix(brand, '#ffffff', 0.14);
    const c2 = light ? mix(brand, '#000000', 0.18) : mix(brand, '#000000', 0.38);
    const ink = light ? '#1c1c1c' : '#ffffff';
    const gold = light ? '#ffffff' : '#ffe0b6';
    const rx = rounded ? 112 : 0;
    const body = logo
      ? `<circle cx="256" cy="262" r="${178 * pad}" fill="#000" opacity=".18" filter="url(#blur)"/>
         <circle cx="256" cy="256" r="${178 * pad}" fill="#ffffff"/>
         <clipPath id="cl"><circle cx="256" cy="256" r="${166 * pad}"/></clipPath>
         <image href="${logo}" x="${256 - 122 * pad}" y="${256 - 122 * pad}" width="${244 * pad}" height="${244 * pad}" preserveAspectRatio="xMidYMid meet" clip-path="url(#cl)"/>`
      : `<g transform="translate(256 244) scale(${1.16 * pad})">
           <g transform="rotate(-23)">${half(ink)}</g>
           <g transform="rotate(23)">${half(ink)}</g>
           <circle r="10" fill="${c2}" stroke="${ink}" stroke-width="5"/>
         </g>
         ${sparkle(378, 140, 26, gold, 0.95)}${sparkle(352, 196, 11, gold, 0.7)}${sparkle(134, 372, 12, gold, 0.55)}`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="${size}" height="${size}">
      <defs>
        <linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient>
        <radialGradient id="hl" cx=".22" cy=".12" r=".85"><stop offset="0" stop-color="#fff" stop-opacity=".30"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></radialGradient>
        <filter id="blur" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="10"/></filter>
        <clipPath id="bg"><rect width="512" height="512" rx="${rx}"/></clipPath>
      </defs>
      <g clip-path="url(#bg)"><rect width="512" height="512" fill="url(#g)"/><rect width="512" height="512" fill="url(#hl)"/>${body}</g>
    </svg>`;
  };
})();
