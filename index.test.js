import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crawl, discoverPaths, mergeItems, scrapeItems, stockChangeCheck } from './index.js';

const item = ({ id, name = `Sör ${id}`, price = 500, label = '', original = 0, out = false }) => `
<div class="item"><div class="item-wrapper"><a href="/p/${id}/" data-wnd_product_item_data='${JSON.stringify({ id, name, price: `${price}.0000`, image: 'x.jpg', detail_url: `/p/${id}/` })}'>
<span class="prd-label prd-out-of-stock"><span class="prd-label-c">${out ? 'Nincs raktáron' : ''}</span></span>
<span class="prd-label"><span class="prd-label-c">${label}</span></span>
<span class="wnd-product-comparative-price-content">${original}</span></a></div></div>`;
const page = (...items) => `<div><h2>Akció</h2></div><div data-wnd_mvc_type="wnd.pc.ProductsZone">${items.map(item).join('')}</div>`;

const OLD = '/keszletkisopres-giga-akcio/';
const MAIN = '/matyinal-a-legjobb-ar/';
const site = (pages) => async (path) => {
        const value = { '/': '<a href="/tavaszi/">Tavaszi akció</a>', '/sitemap.xml': '<loc>https://www.beergourmet.hu/kapcsolat/</loc>', [OLD]: page(), [MAIN]: page(), '/tavaszi/': page(), ...pages }[path];
        if (value instanceof Error) throw value;
        return value ?? null;
};
const promo = (props) => ({ ...props, label: 'MATYINÁL A LEGJOBB ÁR' });
const ids = (products) => products.map(p => p.id);

test('discovers promo pages by path or link text, ignoring products and fixed pages', () => {
        const sitemap = ['/', '/husveti-akcio/', '/p/akcio-sor/', MAIN, '/kapcsolat/'].map(p => `<loc>https://www.beergourmet.hu${p}</loc>`).join('');
        const home = '<a href="/nyar/">Nyári AKCIÓK</a><a href="/?collection=akcio">akció</a><a href="https://example.com/akcio/">akció</a><a href="/husveti-akcio">x</a>';
        assert.deepEqual(discoverPaths(sitemap, home), ['/husveti-akcio/', '/nyar/']);
});

test('recognizes promos by label or by higher original price', () => {
        const flags = scrapeItems(page({ id: 1 }, promo({ id: 2 }), { id: 3, label: 'RÖVID SZAVATOSSÁG' }, { id: 4, original: '1&nbsp;019' }, { id: 5, label: 'ÚJDONSÁG' })).map(i => i.isPromo);
        assert.deepEqual(flags, [false, true, true, true, false]);
});

test('keeps everything from fixed pages but only promos from discovered ones', async () => {
        const products = await crawl(site({ [OLD]: page({ id: 1 }), '/tavaszi/': page({ id: 2 }, promo({ id: 3 })) }));
        assert.deepEqual(ids(products), [1, 3]);
});

test('shows a repeated product once, with the cheapest price and its own URL', async () => {
        const products = await crawl(site({
                [MAIN]: page(promo({ id: 1, name: 'HELL – VILÁGOS 0,5 L', price: 600 })),
                '/tavaszi/': page(promo({ id: 2, name: 'Hell - Világos (0,5 L) SZAVATOSSÁG 2027 01 04', price: 500 }))
        }));
        assert.equal(products.length, 1);
        assert.equal(products[0].price, '500.0000');
        assert.equal(products[0].url, 'https://www.beergourmet.hu/p/2/');
});

test('prefers in-stock active promos over cheaper sold-out or expired ones', () => {
        const merged = (...items) => ids(mergeItems(scrapeItems(page(...items.map(i => ({ ...i, name: 'Hell' }))))));
        assert.deepEqual(merged(promo({ id: 1, price: 400, out: true }), promo({ id: 2, price: 600 })), [2]);
        assert.deepEqual(merged({ id: 1, price: 400 }, promo({ id: 2, price: 600 })), [2]);
});

test('does not merge different sizes', () => {
        assert.equal(mergeItems(scrapeItems(page({ id: 1, name: 'Hell 0,5 L' }, { id: 2, name: 'Hell 5 L' }))).length, 2);
});

test('aborts when a page fails or has unexpected content', async () => {
        await assert.rejects(crawl(site({ '/tavaszi/': new Error('HTTP 500') })), /HTTP 500/);
        await assert.rejects(crawl(site({ [MAIN]: '<h1>Karbantartás</h1>' })), /Unexpected content/);
        await assert.rejects(crawl(site({ '/sitemap.xml': null })), /unavailable/);
});

test('tolerates a deleted page', async () => {
        assert.deepEqual(ids(await crawl(site({ [OLD]: null, [MAIN]: page({ id: 1 }) }))), [1]);
});

test('detects stock changes in both directions', () => {
        const prev = [{ id: 1, outOfStock: true }, { id: 2, outOfStock: false }, { id: 3, outOfStock: false }];
        const curr = [{ id: 1, outOfStock: false }, { id: 2, outOfStock: true }, { id: 3, outOfStock: false }, { id: 4, outOfStock: false }];
        assert.deepEqual(ids(stockChangeCheck(prev, curr, false)), [1]);
        assert.deepEqual(ids(stockChangeCheck(prev, curr, true)), [2]);
});
