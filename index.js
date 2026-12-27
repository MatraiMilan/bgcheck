import { parse } from "node-html-parser";
import fs from "fs";
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const baseUrl = 'https://www.beergourmet.hu';
// Always crawled, every product on them is kept (even without a promo label)
const fixedPaths = ['/keszletkisopres-giga-akcio/', '/matyinal-a-legjobb-ar/'];
// Never crawled, even if discovery finds them (e.g. '/mikulas-napi-akcio/')
const excludedPaths = [];
// Matched against normalized (lowercase, unaccented) paths and link texts
const promoPagePattern = /akcio|keszletkisopr|legjobb ar|karacsonyi ar|kiszemelt|kiarusit|learaz/;
// Matched against normalized product labels
const promoLabelPattern = /akcio|keszletkisopr|legjobb ar|karacsonyi ar|rovid szavatossag|kiarusit|learaz/;
const itemDataAttribute = 'data-wnd_product_item_data';
const snapshotsDir = join(__dirname, 'data', 'snapshots');
const outOfStockText = 'Nincs raktáron';

const normalize = (text) => text
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();

// Same beer listed under different IDs: ignore punctuation and the best-before date
const productKey = (name) => normalize(name).replace(/ ?(rovid )?szavatossag[ \d]*/, '').trim();

const parsePrice = (text) => Number((text ?? '').replace(/&nbsp;/g, '').replace(/[^\d]/g, '')) || 0;

const mapItem = (el, section) => {
        const data = JSON.parse(el.attributes[itemDataAttribute]);
        const image = Array.isArray(data.image) ? data.image[0] : (data.image || null);
        const labels = el.querySelectorAll('.prd-label:not(.prd-out-of-stock) .prd-label-c')
                .map(label => label.innerText.trim())
                .filter(Boolean);
        const originalPrice = parsePrice(el.querySelector('.wnd-product-comparative-price-content')?.innerText);

        return {
                product: {
                        id: data.id,
                        name: data.name,
                        price: data.price,
                        url: `${baseUrl}${data.detail_url}`,
                        image,
                        outOfStock: el.innerText.includes(outOfStockText),
                        section
                },
                labels,
                isPromo: labels.some(label => promoLabelPattern.test(normalize(label))) || originalPrice > Number(data.price)
        };
};

export const scrapeItems = (html) => {
        const root = parse(html);
        const zones = root.querySelectorAll('[data-wnd_mvc_type="wnd.pc.ProductsZone"]');
        let currentSection = null;
        const allItems = [];

        zones.forEach(zone => {
                let node = zone;
                let heading = null;
                while (node.previousElementSibling) {
                        node = node.previousElementSibling;
                        const h = node.querySelector('h1,h2,h3');
                        if (h) { heading = h.innerText.trim(); break; }
                }
                if (heading && heading !== 'Kategóriák') currentSection = heading;
                zone.querySelectorAll('.item > .item-wrapper > a')
                        .forEach(el => allItems.push(mapItem(el, currentSection)));
        });

        return allItems;
};

// In stock first, then active promo, then the lowest price
const isBetter = (a, b) => {
        if (a.product.outOfStock !== b.product.outOfStock) return !a.product.outOfStock;
        if (a.isPromo !== b.isPromo) return a.isPromo;
        return Number(a.product.price) < Number(b.product.price);
};

// Each product appears once, whether it repeats by ID or by name
export const mergeItems = (items) => {
        const mergeBy = (list, keyOf) => {
                const best = new Map();
                list.forEach(item => {
                        const key = keyOf(item);
                        if (!best.has(key) || isBetter(item, best.get(key))) best.set(key, item);
                });
                return [...best.values()];
        };
        return mergeBy(mergeBy(items, i => i.product.id), i => productKey(i.product.name)).map(i => i.product);
};

const toPath = (href) => {
        try {
                const url = new URL(href, baseUrl);
                if (url.host !== new URL(baseUrl).host) return null;
                return url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
        } catch {
                return null;
        }
};

export const discoverPaths = (sitemapXml, homeHtml) => {
        const candidates = [
                ...[...sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, loc]) => ({ path: toPath(loc.trim()), text: '' })),
                ...parse(homeHtml).querySelectorAll('a[href]').map(a => ({ path: toPath(a.getAttribute('href')), text: a.innerText }))
        ];
        const paths = candidates
                .filter(({ path }) => path && path !== '/' && !path.startsWith('/p/'))
                .filter(({ path, text }) => promoPagePattern.test(normalize(path)) || promoPagePattern.test(normalize(text)))
                .map(({ path }) => path);
        return [...new Set(paths)].filter(path => !fixedPaths.includes(path) && !excludedPaths.includes(path));
};

// Returns null if the page no longer exists; throws on any other failure
const fetchText = async (path, attempts = 3) => {
        for (let attempt = 1; ; attempt++) {
                try {
                        const res = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(30000) });
                        if (res.status === 404 || res.status === 410) return null;
                        if (!res.ok) throw new Error(`HTTP ${res.status}`);
                        return await res.text();
                } catch (err) {
                        if (attempt === attempts) throw new Error(`Failed to fetch ${path}: ${err.message}`);
                        await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
                }
        }
};

// Throws if any page fails, so an incomplete crawl never marks products as removed
export const crawl = async (getText = fetchText) => {
        const [sitemapXml, homeHtml] = await Promise.all([getText('/sitemap.xml'), getText('/')]);
        if (!sitemapXml?.includes('<loc>') || !homeHtml) throw new Error('Sitemap or home page is unavailable');

        const paths = [...fixedPaths, ...discoverPaths(sitemapXml, homeHtml)];
        const pages = await Promise.all(paths.map(async path => ({ path, html: await getText(path) })));
        if (pages.every(({ html }) => html === null)) throw new Error('None of the promo pages exist');

        const kept = pages.flatMap(({ path, html }) => {
                if (html === null) {
                        console.warn(`${path}: page not found, skipped`);
                        return [];
                }
                if (!html.includes('data-wnd_mvc_type')) throw new Error(`Unexpected content on ${path}`);

                const items = scrapeItems(html);
                const isFixed = fixedPaths.includes(path);
                const keptItems = isFixed ? items : items.filter(i => i.isPromo);
                console.log(`${path} (${isFixed ? 'fixed' : 'discovered'}): ${items.length} items, ${keptItems.length} kept, ${items.length - keptItems.length} skipped without promo label`);
                const unknownLabels = new Set(items.filter(i => !i.isPromo).flatMap(i => i.labels));
                if (unknownLabels.size) console.log(`  Unrecognized labels: ${[...unknownLabels].join(', ')}`);
                return keptItems;
        });

        const products = mergeItems(kept);
        console.log(`Total: ${products.length} unique products, ${products.filter(p => !p.outOfStock).length} in stock`);
        return products;
};

const readLatestSnapshot = () => {
        if (!fs.existsSync(snapshotsDir)) {
                fs.mkdirSync(snapshotsDir, { recursive: true });
                return [];
        }
        const files = fs.readdirSync(snapshotsDir).filter(f => f.endsWith('.json')).sort();
        if (!files.length) return [];
        return JSON.parse(fs.readFileSync(join(snapshotsDir, files.at(-1)))).products;
};

const toBudapestFilename = (date) => new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Europe/Budapest',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit'
}).format(date).replace(' ', '_').replace(':', '-');

const writeSnapshotToFile = (results) => {
        const now = new Date();
        const filename = toBudapestFilename(now) + '.json';
        fs.writeFileSync(join(snapshotsDir, filename), JSON.stringify({ timestamp: now.toISOString(), products: results }));
        console.log(`Snapshot saved: data/snapshots/${filename}`);
};

const runBuild = () => {
        return import('./build.js').then(({ build }) => build()).catch(console.error);
};

const priceChangeCheck = (prevResults, prevResultsIds, currentResults, currentResultsIds) => {
        const stayedItemIds = prevResultsIds.filter(id => currentResultsIds.includes(id));
        if (!stayedItemIds.length) return [];
        const stayedPrevItems = prevResults.filter(prevItem => stayedItemIds.includes(prevItem.id));
        return stayedPrevItems
                .filter(prev => currentResults.find(curr => prev.id === curr.id && prev.price !== curr.price))
                .map(prev => {
                        const curr = currentResults.find(item => item.id === prev.id);
                        const { price: oldPrice, ...rest } = prev;
                        return { ...rest, oldPrice, newPrice: curr.price };
                });
};

// Items whose stock state flipped to the given one
export const stockChangeCheck = (prevResults, currentResults, outOfStock) => {
        const prevById = new Map(prevResults.map(item => [item.id, item]));
        return currentResults.filter(curr => {
                const prev = prevById.get(curr.id);
                return prev && prev.outOfStock !== curr.outOfStock && curr.outOfStock === outOfStock;
        });
};

const pruneOldSnapshots = () => {
        if (!fs.existsSync(snapshotsDir)) return;
        const sixMonthsAgo = Date.now() - 6 * 30 * 24 * 60 * 60 * 1000;
        fs.readdirSync(snapshotsDir)
                .filter(f => f.endsWith('.json'))
                .forEach(f => {
                        const filePath = join(snapshotsDir, f);
                        const lastModified = fs.statSync(filePath).mtimeMs;
                        if (lastModified < sixMonthsAgo) {
                                fs.unlinkSync(filePath);
                                console.log(`Pruned old snapshot: ${f}`);
                        }
                });
};

const matchResults = (prevResults, currentResults, dryRun) => {
        const prevIds = prevResults.map(({ id }) => id);
        const currIds = currentResults.map(({ id }) => id);

        const removedIds = prevIds.filter(id => !currIds.includes(id));
        const addedIds = currIds.filter(id => !prevIds.includes(id));
        const itemsWithPriceChange = priceChangeCheck(prevResults, prevIds, currentResults, currIds);
        const newOutOfStockItems = stockChangeCheck(prevResults, currentResults, true);
        const backInStockItems = stockChangeCheck(prevResults, currentResults, false);

        if (!(removedIds.length || addedIds.length || itemsWithPriceChange.length || newOutOfStockItems.length || backInStockItems.length)) {
                console.log('No changes detected.');
                return;
        }

        if (removedIds.length) console.log('Removed:', removedIds.map(id => prevResults.find(i => i.id === id)));
        if (addedIds.length) console.log('Added:', addedIds.map(id => currentResults.find(i => i.id === id)));
        if (itemsWithPriceChange.length) console.log('Price changed:', itemsWithPriceChange);
        if (newOutOfStockItems.length) console.log('Out of stock:', newOutOfStockItems);
        if (backInStockItems.length) console.log('Back in stock:', backInStockItems);

        if (dryRun) {
                console.log('Dry run: nothing was written.');
                return;
        }

        pruneOldSnapshots();
        writeSnapshotToFile(currentResults);
        return runBuild();
};

if (process.argv[1] === __filename) {
        try {
                const results = await crawl();
                await matchResults(readLatestSnapshot(), results, process.argv.includes('--dry-run'));
        } catch (err) {
                console.error(`Crawl aborted, no snapshot saved: ${err.message}`);
                process.exitCode = 1;
        }
}
