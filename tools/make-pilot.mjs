/**
 * Emit the outreach-pilot demo pages: one per prospect print shop.
 *
 *   node tools/make-pilot.mjs <pilot.json> [outreachDir]
 *
 * <pilot.json> is the curated prospect list (normalized shape below). For each
 * shop this writes:
 *   public/pilot/<slug>.json              what pilot.html renders, incl. the
 *                                         transient inline workflow built from
 *                                         the shop's own published rules
 *   public/pilot/samples/<slug>-*.pdf|png test files sized to the shop's product
 * and, when outreachDir is given, a draft email per shop plus tracker.csv.
 * Contact details only ever go to outreachDir, never into public/.
 *
 * Shop shape:
 *   { slug, name, website, platform: 'woocommerce'|'shopify',
 *     product: { name, url, trimMm: [w, h] | null },
 *     guidelinesUrl,
 *     rules: { bleedMm, safeZoneMm, minDpi, colorMode: 'cmyk'|'rgb'|null,
 *              fileTypes: ['pdf','raster'], maxFileSizeMb, fontsOutlined,
 *              fontsEmbedded, flattenTransparency, minLineWeightPt,
 *              manual: [string] },
 *     contact: { email, contactPageUrl }, hook, fitScore }
 */

import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const input = process.argv[2];
if (!input) throw new Error('usage: node tools/make-pilot.mjs <pilot.json> [outreachDir]');
const outreachDir = process.argv[3] ? resolve(process.argv[3]) : null;

const DEMO_URL = 'https://demo.filecheck.io/pilot.html?shop=';
const pubDir = join(pkgRoot, 'public', 'pilot');
const sampleDir = join(pubDir, 'samples');
mkdirSync(sampleDir, { recursive: true });

const shops = JSON.parse(readFileSync(resolve(input), 'utf8'));

/* ── profile + workflow ───────────────────────────────────────────────── */

const fmt = (n) => String(Math.round(n * 100) / 100);
const IMPERIAL = ['US', 'USA', 'United States', 'CA', 'Canada'];
/** A length as the shop wrote it: inches first for US/Canadian shops. */
const len = (shop, mm) => IMPERIAL.includes(shop.country)
    ? `${inch(mm)} in (${Math.round(mm * 10) / 10} mm)` : `${fmt(mm)} mm`;
/** Inches to the nearest 1/1000, so 3.175 mm reads 0.125 the way the shop wrote it. */
function inch (mm) { return String(Math.round(mm / 25.4 * 1000) / 1000); }

/** Shop rules -> { profile sections, display rows }. Only what the shop states. */
const buildChecks = (shop) => {
    const r = shop.rules;
    const trim = shop.product.trimMm;
    // Apparel and transfers have a maximum print area, not a fixed trim: it
    // sizes the dpi check but must never reject a smaller design.
    const area = trim ?? shop.product.printAreaMm ?? null;
    const sections = {};
    const rows = [];
    const add = (sid, rid, rule, row) => {
        (sections[sid] ??= {})[rid] = { id: rid, enabled: true, ...rule };
        rows.push(row);
    };

    if (trim) {
        const [w, h] = trim;
        add('geometry', 'geom.page_size', {
            severity: 'reject',
            target: { allowed: [{ width_mm: w, height_mm: h }, { width_mm: h, height_mm: w }], tolerance_mm: 1, autofix_within_percent: 0 },
        }, { label: IMPERIAL.includes(shop.country) ? `Finished size ${inch(w)} × ${inch(h)} in` : `Finished size ${fmt(w)} × ${fmt(h)} mm`, action: 'reject' });
    }
    if (r.bleedMm) {
        add('geometry', 'geom.bleed.required', {
            severity: 'autofix', autofixStrategy: 'add-bleed',
            target: { required_mm: r.bleedMm, tolerance_mm: 0.2, sides: ['all'], fill: 'mirror' },
        }, { label: `${len(shop, r.bleedMm)} bleed on every edge`, action: 'autofix' });
    }
    if (r.safeZoneMm) {
        add('geometry', 'geom.safety_margin', { severity: 'warn', target: { min_mm: r.safeZoneMm } },
            { label: `Keep text ${len(shop, r.safeZoneMm)} inside the trim`, action: 'warn' });
    }
    if (r.minDpi) {
        add('raster', 'raster.effective_dpi', {
            severity: 'warn',
            target: { min_dpi: r.minDpi, target_width_mm: area?.[0] ?? null, target_height_mm: area?.[1] ?? null },
        }, { label: `Images at least ${r.minDpi} dpi at print size`, action: 'warn' });
    }
    if (r.colorMode === 'cmyk') {
        add('color', 'color.mode', { severity: 'autofix', target: { allowed: ['cmyk'], convertSpecialSpaces: true, preserve: [] } },
            { label: `CMYK ${IMPERIAL.includes(shop.country) ? 'color' : 'colour'} (RGB converted automatically)`, action: 'autofix' });
    }
    if (r.fontsOutlined) {
        add('text', 'text.text_outlined_required', { severity: 'autofix', autofixStrategy: 'outline-text' },
            { label: 'Fonts converted to outlines', action: 'autofix' });
    } else if (r.fontsEmbedded) {
        add('text', 'text.fonts_embedded', { severity: 'reject' },
            { label: 'All fonts embedded', action: 'reject' });
    }
    if (r.flattenTransparency) {
        add('raster', 'raster.transparency', { severity: 'autofix', autofixStrategy: 'remove-alpha', target: { allowed: false } },
            { label: 'Transparency flattened', action: 'autofix' });
    }
    if (r.pageCount) {
        add('geometry', 'geom.page_count', { severity: 'reject', target: { min: r.pageCount, max: r.pageCount, allowed: [] } },
            { label: `Exactly ${r.pageCount} pages`, action: 'reject' });
    }
    if (r.maxInkPercent) {
        add('color', 'color.max_ink_coverage', { severity: 'warn', target: { percent: r.maxInkPercent } },
            { label: `Total ink under ${r.maxInkPercent}%`, action: 'warn' });
    }
    if (r.rasterFormats?.length) {
        add('raster', 'raster.format', { severity: 'reject', target: { allowed: r.rasterFormats } },
            { label: `Images as ${r.rasterFormats.map((f) => f.toUpperCase()).join(' or ')} only`, action: 'reject' });
    }
    if (r.transparentBackground) {
        add('raster', 'raster.background_removal', { severity: 'autofix', autofixStrategy: 'remove-bg', target: { remove: true } },
            { label: 'Transparent background (white backgrounds removed)', action: 'autofix' });
    }
    if (r.minLineWeightPt) {
        add('text', 'text.min_stroke_width_pt', { severity: 'warn', target: { pt: r.minLineWeightPt } },
            { label: `Lines at least ${fmt(r.minLineWeightPt)} pt`, action: 'warn' });
    }
    for (const note of r.manual ?? []) rows.push({ label: note, action: 'manual' });

    const profile = {
        id: `prof_pilot_${shop.slug}`,
        schemaVersion: 1,
        description: `${shop.name} published file rules`,
        sections: Object.fromEntries(Object.entries(sections).map(([sid, rules]) => [sid, { id: sid, enabled: true, rules }])),
    };
    return { profile, rows };
};

const TYPES = {
    pdf:    { kind: 'pdf', mimeTypes: ['application/pdf'], extensions: ['pdf'] },
    raster: { kind: 'raster', mimeTypes: ['image/jpeg', 'image/png', 'image/tiff'], extensions: ['jpg', 'jpeg', 'png', 'tif', 'tiff'] },
};

const buildWorkflow = (shop, profile) => ({
    schemaVersion: 1,
    title: `Pilot demo: ${shop.name}`,
    // Nothing happens after the check, so the job stays at intake_done and the
    // visitor can remove a file and try another (same as the free tool).
    trigger: 'manual',
    intake: { ruleId: null, onError: 'halt', enabled: true },
    streams: [],
    merge: { mode: 'none', config: {}, onError: 'halt', enabled: true },
    finalize: [],
    proofing: { enabled: false, type: 'basic', timing: 'after_intake', requireApproval: false, config: {} },
    optionSet: { enabled: false, title: '', description: '', fields: [], config: {} },
    delivery: { enabled: false, destinationIds: [] },
    enabled: true,
    ui: {},
    rule: {
        description: `${shop.name} artwork rules`,
        cardinality: { min: 1, max: 4, slots: [] },
        accepts: (shop.rules.fileTypes?.length ? shop.rules.fileTypes : ['pdf', 'raster']).map((t) => ({
            ...TYPES[t],
            maxSize: Math.round((shop.rules.maxFileSizeMb || 100) * 1e6),
            convertToPdf: false,
            preflight: { enabled: true, profile },
            autofix: { enabled: true },
            repreflight: { enabled: true },
            onFail: 'reject',
        })),
        rejectUnknownTypes: true,
        enabled: true,
        ui: {},
    },
});

/* ── sample files (vector only: no fonts, so nothing unrelated fails) ── */

const buildPdf = (objects) => {
    let body = '%PDF-1.7\n';
    const offsets = [];
    objects.forEach((obj, i) => {
        offsets.push(Buffer.byteLength(body));
        body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    });
    const xref = Buffer.byteLength(body);
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`;
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(body, 'latin1');
};
const stream = (c) => `<< /Length ${Buffer.byteLength(c)} >>\nstream\n${c}\nendstream`;
const pt = (v) => Math.round(v * 72 / 25.4 * 100) / 100;

/**
 * Trim-size pages, RGB art running exactly to the trim: no bleed, wrong
 * colour space. `pages` matches a fixed page count, so the sample shows the
 * bleed and colour fixes instead of stopping at the page-count check.
 */
const noBleedRgb = (wMm, hMm, pages = 1) => {
    const w = pt(wMm), h = pt(hMm), m = Math.min(w, h) * 0.12;
    // Object 3 is the content stream every page shares; pages start at 4.
    const kids = Array.from({ length: pages }, (_, i) => `${4 + i} 0 R`).join(' ');
    return buildPdf([
        '<< /Type /Catalog /Pages 2 0 R >>',
        `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`,
        stream([
            `0.90 0.35 0.05 rg 0 0 ${w} ${h} re f`,
            `1 1 1 rg ${m} ${m} ${w - m * 2} ${h - m * 2} re f`,
            `0.15 0.42 0.85 rg ${m * 1.6} ${h / 2 - m / 2} ${w - m * 3.2} ${m} re f`,
        ].join('\n')),
        ...Array.from({ length: pages }, () => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Contents 3 0 R >>`),
    ]);
};

const crcTable = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c;
    }
    return t;
})();
const crc32 = (buf) => { let c = -1; for (const b of buf) c = crcTable[(c ^ b) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
};
/** A screen-sized image: fine on a phone, far too small at print size. */
const lowResPng = (w, h) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const raw = Buffer.alloc(h * (1 + w * 3));
    for (let y = 0; y < h; y++) {
        const row = y * (1 + w * 3);
        for (let x = 0; x < w; x++) {
            const p = row + 1 + x * 3;
            raw[p] = Math.round(40 + (x / w) * 180); raw[p + 1] = Math.round(90 + (y / h) * 120); raw[p + 2] = 210;
        }
    }
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
    ]);
};

const writeSamples = (shop) => {
    const out = [];
    const types = shop.rules.fileTypes?.length ? shop.rules.fileTypes : ['pdf', 'raster'];
    // Custom-size products (banners) have no fixed trim; a 1000 x 500 mm file stands in.
    const [w, h] = shop.product.trimMm ?? shop.product.printAreaMm ?? [1000, 500];
    if (types.includes('pdf')) {
        const name = `${shop.slug}-no-bleed.pdf`;
        writeFileSync(join(sampleDir, name), noBleedRgb(w, h, shop.rules.pageCount || 1));
        out.push({ label: `No bleed, RGB ${IMPERIAL.includes(shop.country) ? 'color' : 'colour'}${shop.rules.pageCount ? `, ${shop.rules.pageCount} pages` : ''} (PDF)`, href: `pilot/samples/${name}` });
        if (shop.product.trimMm && Math.abs(w - 210) + Math.abs(h - 297) > 20) {
            const wrong = `${shop.slug}-wrong-size.pdf`;
            writeFileSync(join(sampleDir, wrong), noBleedRgb(210, 297));
            out.push({ label: 'Wrong size: an A4 page (PDF)', href: `pilot/samples/${wrong}` });
        }
    }
    if (types.includes('raster') || shop.rules.minDpi) {
        const name = `${shop.slug}-low-res.png`;
        const ratio = w / h;
        writeFileSync(join(sampleDir, name), lowResPng(Math.round(ratio >= 1 ? 320 : 320 * ratio), Math.round(ratio >= 1 ? 320 / ratio : 320)));
        out.push({ label: 'Low-resolution photo (PNG)', href: `pilot/samples/${name}` });
    }
    if (shop.rules.transparentBackground) {
        const name = `${shop.slug}-white-background.png`;
        copyFileSync(join(pkgRoot, 'public', 'samples', 'logo-whitebg.png'), join(sampleDir, name));
        out.push({ label: 'Logo on a white background (PNG)', href: `pilot/samples/${name}` });
    }
    return out;
};

/* ── outreach drafts (private: never written under public/) ───────────── */

const listJoin = (a) => a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`;

const emailDraft = (shop, rows) => {
    const colour = IMPERIAL.includes(shop.country) ? 'color' : 'colour';
    const r = shop.rules;
    const asks = [
        r.bleedMm && `${IMPERIAL.includes(shop.country) ? `${inch(r.bleedMm)} in` : `${fmt(r.bleedMm)} mm`} bleed`,
        r.colorMode === 'cmyk' && `CMYK ${colour}`,
        r.transparentBackground && 'transparent backgrounds',
        r.pageCount && `exactly ${r.pageCount} pages`,
        r.minDpi && `${r.minDpi} dpi images`,
        r.fontsOutlined && 'outlined fonts',
        !r.fontsOutlined && r.fontsEmbedded && 'embedded fonts',
    ].filter(Boolean).slice(0, 3);
    if (!asks.length) asks.push('print-ready files');
    const fixes = [];
    if (r.bleedMm) fixes.push('adds the missing bleed');
    if (r.colorMode === 'cmyk') fixes.push('converts RGB to CMYK');
    if (r.transparentBackground) fixes.push('removes a white background');
    if (r.rasterFormats?.length) fixes.push(`blocks anything that isn't a ${r.rasterFormats.map((f) => f.toUpperCase()).join(' or ')}`);
    if (shop.product.trimMm) fixes.push('stops a wrong-size file');
    if (r.pageCount) fixes.push('stops a file with the wrong page count');
    if (r.minDpi) fixes.push('warns about a low-resolution image');
    const where = shop.platform === 'shopify' ? 'a Shopify app' : 'a WooCommerce plugin';
    return `To: ${shop.contact.email || `(contact form) ${shop.contact.contactPageUrl}`}
Subject: Your artwork guidelines, as an automatic check

Hi ${shop.name} team,

Your artwork guidelines ask customers for ${listJoin(asks)}. I turned that page into an automatic check that runs the moment a customer uploads a file on your ${shop.product.name} page.

Here it is running on your own rules:
${DEMO_URL}${shop.slug}

Try the test files on that page. Filecheck ${listJoin(fixes)}, then shows the customer what changed before the order is placed.

It's ${where}, free to install and try. If it's useful, I'm happy to set it up on your store with these rules already in place.

Isaac Coker
Filecheck, filecheck.io

If this isn't relevant, reply "no" and I won't follow up.

---
Notes for you (not part of the email)
Hook: ${shop.hook}
Product page: ${shop.product.url}
Guidelines: ${shop.guidelinesUrl}
Fit score: ${shop.fitScore}
`;
};

const csv = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
const tracker = [['slug', 'shop', 'country', 'platform', 'fit', 'email', 'contact_page', 'demo_url', 'sent', 'opened_demo', 'replied', 'installed', 'review', 'notes'].join(',')];

for (const shop of shops) {
    const { profile, rows } = buildChecks(shop);
    const samples = writeSamples(shop);
    const trim = shop.product.trimMm;
    const page = {
        slug: shop.slug,
        name: shop.name,
        platform: shop.platform,
        guidelinesUrl: shop.guidelinesUrl,
        product: {
            name: shop.product.name,
            meta: trim ? `${fmt(trim[0])} × ${fmt(trim[1])} mm finished size`
                : shop.product.printAreaMm ? `Print area up to ${fmt(shop.product.printAreaMm[0])} × ${fmt(shop.product.printAreaMm[1])} mm`
                : 'Custom size',
        },
        rules: rows,
        samples,
        workflow: buildWorkflow(shop, profile),
    };
    writeFileSync(join(pubDir, `${shop.slug}.json`), JSON.stringify(page, null, 4) + '\n');

    if (outreachDir) {
        mkdirSync(join(outreachDir, 'emails'), { recursive: true });
        writeFileSync(join(outreachDir, 'emails', `${shop.slug}.md`), emailDraft(shop, rows));
        tracker.push([shop.slug, shop.name, shop.country, shop.platform, shop.fitScore, shop.contact.email, shop.contact.contactPageUrl,
            DEMO_URL + shop.slug, '', '', '', '', '', ''].map(csv).join(','));
    }
    console.log(`${shop.slug}: ${rows.length} rules, ${samples.length} samples`);
}

if (outreachDir) writeFileSync(join(outreachDir, 'tracker.csv'), tracker.join('\n') + '\n');
