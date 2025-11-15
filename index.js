const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const NodeCache = require('node-cache');
const rateLimit = require('express-rate-limit');

const app = express();
const cache = new NodeCache({ stdTTL: 60 * 5 }); // cache for 5 minutes

// Rate Limiter
const limiter = rateLimit({
  windowMs: 30 * 1000,
  max: 30,
  message: { error: 'Too many requests, slow down.' }
});
app.use(limiter);

app.get('/api/prices', async (req, res) => {
  try {
    const brand = (req.query.brand || '').trim();
    const model = (req.query.model || '').trim();
    if (!brand && !model) return res.status(400).json({ error: 'brand or model required' });

    const q = encodeURIComponent(`${brand} ${model}`.trim());
    const cacheKey = `prices:${q}`;
    const cached = cache.get(cacheKey);
    if (cached) return res.json({ source: 'cache', ...cached });

    const [stockx, goat, flightclub] = await Promise.all([
      fetchStockX(q).catch(() => null),
      fetchGOAT(q).catch(() => null),
      fetchFlightClub(q).catch(() => null)
    ]);

    const results = { stockx, goat, flightclub };

    const priceCandidates = [];
    if (stockx && typeof stockx.lowestAsk === 'number') priceCandidates.push({ site: 'StockX', price: stockx.lowestAsk, url: stockx.url });
    if (goat && typeof goat.lowestAsk === 'number') priceCandidates.push({ site: 'GOAT', price: goat.lowestAsk, url: goat.url });
    if (flightclub && typeof flightclub.price === 'number') priceCandidates.push({ site: 'Flight Club', price: flightclub.price, url: flightclub.url });

    const best = priceCandidates.length
      ? priceCandidates.reduce((a, b) => (a.price <= b.price ? a : b))
      : null;

    const payload = { results, best };
    cache.set(cacheKey, payload);

    return res.json({ source: 'live', ...payload });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'internal error' });
  }
});

// StockX Scraper
async function fetchStockX(query) {
  const searchUrl = `https://stockx.com/api/browse?_search=${query}&page=1&limit=10`;
  const headers = { 'User-Agent': 'Mozilla/5.0 (compatible)' };

  const r = await axios.get(searchUrl, { headers, timeout: 8000 });

  if (r.data && r.data.Products && r.data.Products.length) {
    const p = r.data.Products[0];
    return {
      lowestAsk: p.lowest_ask ? Number(p.lowest_ask) : null,
      url: p.url ? `https://stockx.com${p.url}` : null,
      raw: p
    };
  }
  return null;
}

// GOAT Scraper
async function fetchGOAT(query) {
  const searchUrl = `https://www.goat.com/search?query=${query}`;
  const headers = { 'User-Agent': 'Mozilla/5.0 (compatible)' };
  const r = await axios.get(searchUrl, { headers, timeout: 10000 });

  const $ = cheerio.load(r.data);

  const ld = $('script[type="application/ld+json"]').map((i, el) => $(el).html()).get();
  for (const js of ld) {
    try {
      const obj = JSON.parse(js);
      if (obj && obj.offers && obj.offers.price) {
        return { lowestAsk: Number(obj.offers.price), url: searchUrl, raw: obj };
      }
    } catch {}
  }

  const priceText =
    $('[data-test="product-price"]').first().text() ||
    $('.product-card .price').first().text();

  const price = parsePriceString(priceText);
  return price ? { lowestAsk: price, url: searchUrl } : null;
}

// Flight Club Scraper
async function fetchFlightClub(query) {
  const searchUrl = `https://www.flightclub.com/catalogsearch/result/?q=${query}`;
  const headers = { 'User-Agent': 'Mozilla/5.0 (compatible)' };
  const r = await axios.get(searchUrl, { headers, timeout: 10000 });

  const $ = cheerio.load(r.data);
  const priceText =
    $('.price').first().text() ||
    $('.product-listing .price').first().text();

  const price = parsePriceString(priceText);
  return price ? { price, url: searchUrl } : null;
}

// Price Parser
function parsePriceString(str) {
  if (!str) return null;
  const m = String(str).replace(/\s+/g, '').match(/([\d,]+\.\d{2})/);
  return m ? Number(m[1].replace(/,/g, '')) : null;
}

// Start Server
const PORT = process.env.PORT || 7070;
app.listen(PORT, () => console.log("Price proxy running on port", PORT));
