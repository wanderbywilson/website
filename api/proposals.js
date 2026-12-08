// /api/proposals — Proposal Studio storage endpoint.
//
//   GET  ?id={id}          → public read of a published proposal (powers /proposals/{id}
//                            for proposals created in the Studio; static ones still live
//                            in proposals-data.js and never hit this endpoint).
//   POST {passcode, action} → Studio operations (see _auth.js for who can sign in):
//        action:'auth'                  → validate passcode for the Studio gate → {role, name}
//        everything below needs the "proposals" area (owner, or ticked on the Team card)
//        action:'list'                  → index of proposals (+ viewed flag)
//        action:'load'   {id}           → full proposal JSON for editing
//        action:'save'   {id?, proposal}→ create/update; returns {id, url}
//        action:'delete' {id}           → remove proposal + its view record
//
// Proposal JSON lives at proposals/{id}.json in the private wndr-proposals Blob
// store; a light index at proposals/_index.json powers the Studio list without
// N reads. View records live at views/{id}.json (see proposal-viewed.js).

const { blobPutJSON, blobGetJSON, blobList, blobDelete, blobPutBinary, blobGetRaw } = require('./_blob');
const { whoIs, can, loadMembers, saveMembers } = require('./_auth');

const INDEX_PATH = 'proposals/_index.json';
const SITE = 'https://www.wanderbywilson.com';

function noRobots(res) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Cache-Control', 'no-store');
}

function cleanId(id) {
    return typeof id === 'string' && /^[a-z0-9-]{1,80}$/.test(id) ? id : null;
}

function slugify(s) {
    return (s || '')
        .toLowerCase()
        .replace(/<[^>]+>/g, '')
        .replace(/&[a-z#0-9]+;/g, ' ')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
}

function randomSuffix() {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    let out = '';
    for (let i = 0; i < 4; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
}

// The public GET is what a client's browser downloads, so anything advisor-only
// comes off here: notes, booking routes, amenity comparisons, the social line,
// and the hotels we set aside ("also considered" is internal only). The Studio
// loads the full record through the passcode-gated 'load' action instead.
const ADVISOR_ONLY = ['advisorNote', 'bookingPartners', 'amenitiesNote', 'partnerPerks', 'whyRecommended',
    'socialHook', 'considered', 'consideredWhy'];
function publicView(p) {
    if (!p || !Array.isArray(p.hotels)) return p;
    const pub = Object.assign({}, p);
    delete pub.guideNotes;   // advisor-only source notes for new guides (2026-10-21)
    return Object.assign(pub, {
        hotels: p.hotels
            .filter(h => !(h && h.considered))
            .map(h => {
                const out = Object.assign({}, h);
                ADVISOR_ONLY.forEach(k => { delete out[k]; });
                return out;
            })
    });
}

// ── Public guide pages (2026-12-08) ──────────────────────────────────────
// /guides/{id} rewrites to /api/proposals?guide={id}. Only lookbooks saved as
// "Public lookbook" (audience 'public') and not drafts are served; anything else
// is a 404, so a client proposal can never be read through this address. The page
// is proposal.html with real head tags, the guide data preloaded, and the full
// guide text in <main> for readers without JavaScript. The browser then draws the
// normal page over it. /proposals/{id} is unchanged and stays noindex.
const stripTags = s => String(s == null ? '' : s).replace(/<[^>]+>/g, '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attr = s => stripTags(s).replace(/"/g, '&quot;');
let shellCache = null;

async function pageShell(req) {
    if (shellCache && Date.now() - shellCache.at < 10 * 60 * 1000) return shellCache.html;
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'www.wanderbywilson.com';
    const proto = /^(localhost|127\.)/.test(host) ? 'http' : 'https';
    const r = await fetch(`${proto}://${host}/proposal.html`);
    if (!r.ok) throw new Error('proposal.html ' + r.status);
    const html = await r.text();
    shellCache = { at: Date.now(), html };
    return html;
}

function guideText(P) {
    const out = [];
    const paras = s => String(s || '').split(/\n\s*\n/).filter(Boolean).map(t => `<p>${stripTags(t)}</p>`).join('');
    out.push(`<header>${P.kicker ? `<p>${stripTags(P.kicker)}</p>` : ''}<h1>${stripTags(P.title)}</h1>${paras(P.lede)}</header>`);
    const ms = (P.moments || []).filter(m => m && m.title);
    if (ms.length) out.push(`<nav><h2>${stripTags(P.momentsLabel || 'Find your safari moment')}</h2><ul>${ms.map(m => `<li>${stripTags(m.title)}: ${stripTags([m.month, m.place].filter(Boolean).join(', '))}</li>`).join('')}</ul></nav>`);
    (P.destinations || []).forEach(d => {
        const picks = (d.picks || []).filter(p => p && p.name);
        out.push('<section>');
        out.push(`<h2>${stripTags(d.monthLabel || d.name)}${picks.length ? ': ' + stripTags(picks[0].name) : (d.region ? ': ' + stripTags(d.region) : '')}</h2>`);
        if (d.overview) out.push(`<p>${stripTags(d.overview)}</p>`);
        if (d.heroImage) out.push(`<img src="${attr(d.heroImage)}" alt="${attr((d.name || '') + (d.region ? ', ' + d.region : ''))}" loading="lazy">`);
        picks.forEach(p => {
            if (picks.length > 1) out.push(`<h3>${stripTags(p.name)}</h3>`);
            if (p.why) out.push(`<p>${stripTags(p.why)}</p>`);
            if (p.month) out.push(`<p><strong>In ${stripTags(d.monthLabel || d.name)}:</strong> ${stripTags(p.month)}</p>`);
            const todo = (p.todo || []).filter(Boolean);
            if (todo.length) out.push(`<h4>${stripTags(P.todoLabel || 'Things to do')}</h4><ul>${todo.map(t => `<li>${stripTags(t)}</li>`).join('')}</ul>`);
            const caps = p.photoCaptions || [];
            (p.photos || []).filter(Boolean).forEach((src, i) => {
                out.push(`<img src="${attr(src)}" alt="${attr(caps[i] || p.name)}" loading="lazy">`);
            });
            caps.filter(Boolean).forEach(c => out.push(`<p>${stripTags(c)}</p>`));
        });
        if (!picks.length && (d.highlights || []).length) out.push(`<ul>${d.highlights.map(h => `<li>${stripTags(h.title || h)}</li>`).join('')}</ul>`);
        out.push('</section>');
    });
    const cta = P.closeCta && P.closeCta.url ? P.closeCta : null;
    if (P.footNote) out.push(`<p><small>${stripTags(P.footNote)}</small></p>`);
    if (P.closeCustom && P.closeTitle) out.push(`<h2>${stripTags(P.closeTitle)}</h2>${paras(P.closeLede)}`);
    else if (P.pickBook && P.pickBook.text) out.push(`<p>${stripTags(P.pickBook.text)}</p>`);
    if (cta) out.push(`<p><a href="${attr(cta.url)}">${stripTags(cta.label || 'Start planning')}</a></p>`);
    return `<div class="guide-static">${out.join('\n')}</div>`;
}

async function guidePage(req, res) {
    const id = cleanId(String(req.query.guide || ''));
    const notFound = () => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.status(404).send('<!doctype html><title>Not found</title><p>Not found. <a href="/">Wander by Wilson</a></p>'); };
    if (!id) return notFound();
    const doc = await blobGetJSON(`proposals/${id}.json`).catch(() => null);
    const P = doc && doc.proposal;
    if (!P || P.audience !== 'public' || P.mode !== 'lookbook' || (P.status || 'draft') === 'draft') return notFound();

    const pub = publicView(P);
    const url = `${SITE}/guides/${id}`;
    const title = stripTags(P.metaTitle || P.title || 'Wander by Wilson');
    const desc = stripTags(P.metaDescription || String(P.lede || P.intro || '').split(/\n\s*\n/)[0]).slice(0, 300);
    const firstHero = ((P.destinations || []).find(d => d && d.heroImage) || {}).heroImage || ((P.hotels || [])[0] || {}).heroImage || `${SITE}/welcome-guide-images/og-card.jpg`;
    let html = await pageShell(req);
    const head = [
        `<title>${title}</title>`,
        `<meta name="description" content="${attr(desc)}">`,
        `<link rel="canonical" href="${url}">`,
        `<meta property="og:title" content="${attr(title)}">`,
        `<meta property="og:description" content="${attr(desc)}">`,
        `<meta property="og:image" content="${attr(firstHero)}">`,
        `<meta property="og:url" content="${url}">`,
        `<meta name="twitter:card" content="summary_large_image">`,
        `<script>document.documentElement.classList.add('js');window.__PRELOAD=${JSON.stringify({ id, proposal: pub }).replace(/</g, '\\u003c')};</script>`,
        `<style>html.js .guide-static{display:none}.guide-static{max-width:760px;margin:0 auto;padding:48px 24px;font-family:Georgia,serif;line-height:1.6}.guide-static img{max-width:100%;height:auto}</style>`
    ].join('\n    ');
    html = html
        .replace(/<meta name="robots"[^>]*>\s*/i, '')
        .replace(/<title>[^<]*<\/title>/i, '')
        .replace(/<meta name="description"[^>]*>/i, '')
        .replace(/<meta property="og:(title|description|image)"[^>]*>\s*/gi, '')
        .replace(/<\/head>/i, `    ${head}\n</head>`)
        .replace('<main id="proposalRoot"></main>', `<main id="proposalRoot">${guideText(pub)}</main>`);

    res.setHeader('X-Robots-Tag', 'all');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=86400');
    return res.status(200).send(html);
}

module.exports = async (req, res) => {
    noRobots(res);

    try {
        // HEAD too for /guides/ pages, so link checkers see a 200 (2026-12-08).
        if (req.method === 'GET' || (req.method === 'HEAD' && req.query && req.query.guide !== undefined)) {
            // Photos uploaded through the Studio's photo manager (?img=key).
            // Served from here rather than a separate function: the Hobby plan
            // allows 12 serverless functions and the repo is at that limit.
            const img = (req.query && req.query.img) || '';
            if (img) {
                if (!/^[a-z0-9-]{1,120}\.jpg$/.test(String(img))) return res.status(400).json({ error: 'Bad image key' });
                const file = await blobGetRaw(`proposal-images/${img}`);
                if (!file || !file.type.startsWith('image/')) return res.status(404).json({ error: 'Not found' });
                res.setHeader('Content-Type', file.type);
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                return res.status(200).send(file.buf);
            }
            // Public guide pages (?guide=id, served at /guides/{id}): server-built HTML
            // so ChatGPT, Google and link previews can read public roundups.
            if (req.query && req.query.guide !== undefined) return guidePage(req, res);
            const id = cleanId((req.query && req.query.id) || '');
            if (!id) return res.status(400).json({ error: 'Missing or invalid id' });
            const doc = await blobGetJSON(`proposals/${id}.json`);
            if (!doc) return res.status(404).json({ error: 'Not found' });
            return res.status(200).json({ id, proposal: publicView(doc.proposal) });
        }

        if (req.method !== 'POST') {
            res.setHeader('Allow', 'GET, POST');
            return res.status(405).json({ error: 'Method not allowed' });
        }

        let body = req.body;
        if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
        body = body || {};

        const user = await whoIs(body.passcode);
        if (!user) return res.status(401).json({ error: 'Wrong passcode' });

        const action = body.action || '';

        // The Studio gate calls this for every login, so managers pass here;
        // the role tells the Studio which areas to show.
        if (action === 'auth') {
            // "Last signed in" on Wilson's Team card. Best effort: never block a login on it.
            if (user.memberId) {
                try {
                    const members = await loadMembers();
                    const m = members.find(x => x.id === user.memberId);
                    if (m) { m.lastSeenAt = new Date().toISOString(); await saveMembers(members); }
                } catch (e) { console.error('lastSeenAt update failed:', e); }
            }
            return res.status(200).json({ ok: true, role: user.role, name: user.name, areas: user.areas });
        }

        // Proposals carry client names and rates: only for people given that area.
        if (!can(user, 'proposals')) return res.status(403).json({ error: 'You don’t have access to proposals' });

        if (action === 'list') {
            const index = (await blobGetJSON(INDEX_PATH)) || {};
            // One-time backfill: entries saved before 2026-11-12 have no audience flag.
            const missing = Object.keys(index).filter(id => index[id].audience === undefined);
            if (missing.length) {
                await Promise.all(missing.map(async (id) => {
                    const doc = await blobGetJSON(`proposals/${id}.json`).catch(() => null);
                    index[id].audience = doc && doc.proposal && doc.proposal.audience === 'public' ? 'public' : '';
                }));
                await blobPutJSON(INDEX_PATH, index);
            }
            const viewBlobs = await blobList('views/');
            const viewIds = viewBlobs
                .map(b => (b.pathname.match(/^views\/(.+)\.json$/) || [])[1])
                .filter(id => id && index[id]);
            const views = {};
            await Promise.all(viewIds.map(async (id) => {
                views[id] = await blobGetJSON(`views/${id}.json`).catch(() => null);
            }));
            const items = Object.entries(index)
                .map(([id, meta]) => ({
                    id, ...meta,
                    viewed: !!views[id],
                    views: views[id] ? views[id].count || 0 : 0,
                    firstViewedAt: views[id] ? views[id].firstViewedAt || null : null,
                    lastViewedAt: views[id] ? views[id].lastViewedAt || null : null,
                    // Who opened it (roundups): Instagram handles from ManyChat links + distinct browsers.
                    people: views[id] && views[id].people ? Object.entries(views[id].people)
                        .map(([handle, v]) => ({ handle, count: v.count, lastAt: v.lastAt }))
                        .sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || '')) : [],
                    uniques: views[id] && views[id].vids ? Object.keys(views[id].vids).length : 0,
                    url: `${SITE}/proposals/${id}`
                }))
                .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
            return res.status(200).json({ ok: true, proposals: items });
        }

        if (action === 'load') {
            const id = cleanId(body.id);
            if (!id) return res.status(400).json({ error: 'Missing or invalid id' });
            const doc = await blobGetJSON(`proposals/${id}.json`);
            if (!doc) return res.status(404).json({ error: 'Not found' });
            return res.status(200).json({ ok: true, id, proposal: doc.proposal });
        }

        // Photo upload from the Studio's photo manager. The browser downscales
        // first (≤2000px JPEG), so the body stays well under Vercel's limit.
        // Stored privately; served to client pages by GET /api/proposals?img=.
        if (action === 'uploadImage') {
            const data = typeof body.data === 'string' ? body.data : '';
            if (!data) return res.status(400).json({ error: 'No image data' });
            const buf = Buffer.from(data, 'base64');
            if (!buf.length || buf.length > 4 * 1024 * 1024) return res.status(400).json({ error: 'Image too large' });
            const key = `${Date.now().toString(36)}-${randomSuffix()}${randomSuffix()}-${slugify(body.filename || 'photo').slice(0, 40) || 'photo'}.jpg`;
            await blobPutBinary(`proposal-images/${key}`, buf, 'image/jpeg');
            return res.status(200).json({ url: `/api/proposals?img=${encodeURIComponent(key)}` });
        }

        if (action === 'save') {
            const proposal = body.proposal;
            if (!proposal || typeof proposal !== 'object' || !Array.isArray(proposal.hotels)) {
                return res.status(400).json({ error: 'Invalid proposal payload' });
            }
            let id = cleanId(body.id);
            if (!id) {
                const base = slugify(proposal.slugBase || proposal.preparedFor || proposal.title) || 'proposal';
                id = `${base}-${randomSuffix()}`;
            }
            delete proposal.slugBase;

            const now = new Date().toISOString();
            const existing = await blobGetJSON(`proposals/${id}.json`);
            await blobPutJSON(`proposals/${id}.json`, {
                proposal,
                createdAt: (existing && existing.createdAt) || now,
                updatedAt: now
            });

            const index = (await blobGetJSON(INDEX_PATH)) || {};
            index[id] = {
                status: proposal.status === 'draft' ? 'draft' : 'live',
                title: (proposal.title || '').replace(/<[^>]+>/g, ''),
                preparedFor: proposal.preparedFor || '',
                dates: (proposal.dates || '').replace(/<[^>]+>/g, ''),
                // For grouping the Studio list: client → trip (place · dates) → versions.
                mode: proposal.mode === 'lookbook' ? 'lookbook' : 'quote',
                destination: (Array.isArray(proposal.destinations) ? proposal.destinations : [])
                    .map(d => d && !d.off && d.name ? String(d.name) : '').filter(Boolean).join(' & '),
                hotelCount: proposal.hotels.length,
                // Public lookbooks (Instagram shortlists) list under Marketing → Roundups, not with client proposals.
                audience: proposal.audience === 'public' ? 'public' : '',
                createdAt: (existing && existing.createdAt) || now,
                updatedAt: now
            };
            await blobPutJSON(INDEX_PATH, index);

            return res.status(200).json({ ok: true, id, url: `${SITE}/proposals/${id}` });
        }

        if (action === 'delete') {
            const id = cleanId(body.id);
            if (!id) return res.status(400).json({ error: 'Missing or invalid id' });
            await blobDelete([`proposals/${id}.json`, `views/${id}.json`]);
            const index = (await blobGetJSON(INDEX_PATH)) || {};
            delete index[id];
            await blobPutJSON(INDEX_PATH, index);
            return res.status(200).json({ ok: true });
        }

        return res.status(400).json({ error: `Unknown action: ${action}` });
    } catch (err) {
        console.error('proposals API error:', err);
        return res.status(500).json({ error: 'Server error — please try again' });
    }
};
