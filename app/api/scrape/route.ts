import * as cheerio from "cheerio";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_MAX_PAGES = 10;
const DEFAULT_MAX_PRODUCTS = 500;
// Hard caps to prevent accidental huge crawls / timeouts.
const HARD_MAX_PAGES = 50;
const HARD_MAX_PRODUCTS = 2000;

type ScrapedProduct = {
  name: string;
  price: string | null;
  compareAtPrice: string | null;
  discountPercent: string | null;
  vendor: string | null;
  productType: string | null;
  tags: string[] | null;
  sku: string | null;
  availability: "in_stock" | "out_of_stock" | null;
  variantsCount: number | null;
  variants: string[] | null;
  productUrl: string;
  imageUrl: string | null;
};

type ShopifyProductsJson = {
  products: Array<{
    id: number;
    title: string;
    handle: string;
    vendor?: string;
    product_type?: string;
    tags?: string;
    images?: Array<{ src?: string }>;
    image?: { src?: string } | null;
    variants?: Array<{
      title?: string;
      price?: string;
      compare_at_price?: string | null;
      sku?: string | null;
      available?: boolean;
    }>;
  }>;
};

function toAbsoluteUrl(maybeUrl: string, baseUrl: string): string {
  return new URL(maybeUrl, baseUrl).toString();
}

function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function stripHtmlTags(s: string): string {
  // Handles cases like Shopify money_format: "<span class=money>₹ {{amount}}</span>"
  // or HTML-escaped strings that decode into tags.
  return s.replace(/<[^>]*>/g, "");
}

function extractCurrencyFromText(raw: string): string | null {
  const cleaned = normalizeWhitespace(stripHtmlTags(raw));
  if (!cleaned) return null;
  const currencyRegex =
    /(?:USD|CAD|AUD|NZD|EUR|GBP|INR|JPY)\s*[\d,.]+|[$€£₹]\s*[\d,.]+/gi;
  const tokens = cleaned.match(currencyRegex) ?? [];
  if (tokens.length > 0) return normalizeWhitespace(tokens[tokens.length - 1]);
  // Fallback: if it at least contains a digit, return cleaned
  return /\d/.test(cleaned) ? cleaned : null;
}

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string"
      ? Number(value)
      : NaN;
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  return Math.max(min, Math.min(max, i));
}

function safeJsonParse(s: string): unknown | null {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function* walkJsonLd(node: unknown): Generator<Record<string, unknown>> {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const item of node) yield* walkJsonLd(item);
    return;
  }
  if (typeof node !== "object") return;

  const obj = node as Record<string, unknown>;
  yield obj;

  const graph = obj["@graph"];
  if (graph) yield* walkJsonLd(graph);

  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") yield* walkJsonLd(value);
  }
}

function pickFirstString(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    for (const item of v) {
      const s = pickFirstString(item);
      if (s) return s;
    }
  }
  return null;
}

function extractPriceFromJsonLd(node: Record<string, unknown>): string | null {
  // Schema.org Product → offers.price
  const offers = node.offers;
  if (offers && typeof offers === "object") {
    const offerObj = offers as Record<string, unknown>;
    const price =
      pickFirstString(offerObj.price) ??
      pickFirstString(offerObj.lowPrice) ??
      pickFirstString(offerObj.highPrice);
    if (price) return normalizeWhitespace(price);
  }

  // Some sites: price in "price" directly
  const directPrice = pickFirstString(node.price);
  if (directPrice) return normalizeWhitespace(directPrice);

  return null;
}

function looksLikeProductUrl(href: string): boolean {
  // Shopify: /products/...
  // Others: /product/..., /p/...
  return (
    href.includes("/products/") ||
    href.includes("/product/") ||
    href.includes("/p/") ||
    href.includes("/item/")
  );
}

function extractFromJsonLd(html: string, baseUrl: string): ScrapedProduct[] {
  const $ = cheerio.load(html);
  const results: ScrapedProduct[] = [];

  const scripts = $('script[type="application/ld+json"]')
    .map((_, el) => $(el).text())
    .get();

  for (const raw of scripts) {
    const parsed = safeJsonParse(raw);
    if (!parsed) continue;

    for (const obj of walkJsonLd(parsed)) {
      const type = pickFirstString(obj["@type"]);

      // Product objects
      if (type?.toLowerCase() === "product") {
        const name = normalizeWhitespace(pickFirstString(obj.name) ?? "");
        if (!name) continue;

        const url =
          pickFirstString(obj.url) ??
          pickFirstString(obj["@id"]) ??
          pickFirstString(obj.mainEntityOfPage);
        if (!url) continue;

        const productUrl = toAbsoluteUrl(url, baseUrl);
        const imageUrlRaw = pickFirstString(obj.image);
        const imageUrl = imageUrlRaw
          ? toAbsoluteUrl(imageUrlRaw, baseUrl)
          : null;
        const price = extractPriceFromJsonLd(obj);

        results.push({
          name,
          price,
          compareAtPrice: null,
          discountPercent: null,
          vendor: null,
          productType: null,
          tags: null,
          sku: null,
          availability: null,
          variantsCount: null,
          variants: null,
          productUrl,
          imageUrl,
        });
        continue;
      }

      // ItemList (common on collection/category pages)
      if (type?.toLowerCase() === "itemlist") {
        const list = obj.itemListElement;
        const elems = Array.isArray(list) ? list : list ? [list] : [];
        for (const el of elems) {
          if (!el || typeof el !== "object") continue;
          const li = el as Record<string, unknown>;
          const item =
            li.item && typeof li.item === "object"
              ? (li.item as Record<string, unknown>)
              : li;

          const itemName = normalizeWhitespace(
            pickFirstString(item.name) ?? ""
          );
          const itemUrl =
            pickFirstString(item.url) ??
            pickFirstString(item["@id"]) ??
            pickFirstString(li.url) ??
            pickFirstString(li["@id"]);

          if (!itemUrl) continue;
          const productUrl = toAbsoluteUrl(itemUrl, baseUrl);
          if (!looksLikeProductUrl(productUrl)) continue;

          const imageUrlRaw = pickFirstString(item.image);
          const imageUrl = imageUrlRaw
            ? toAbsoluteUrl(imageUrlRaw, baseUrl)
            : null;
          const price = extractPriceFromJsonLd(item);

          results.push({
            name:
              itemName ||
              normalizeWhitespace(
                new URL(productUrl).pathname.split("/").pop() ?? ""
              ),
            price,
            compareAtPrice: null,
            discountPercent: null,
            vendor: null,
            productType: null,
            tags: null,
            sku: null,
            availability: null,
            variantsCount: null,
            variants: null,
            productUrl,
            imageUrl,
          });
        }
      }
    }
  }

  return results;
}

function extractFromDomHeuristics(
  html: string,
  baseUrl: string
): ScrapedProduct[] {
  const $ = cheerio.load(html);
  const results: ScrapedProduct[] = [];

  // Magento-style product listing (e.g., pickleballoutlet.in)
  // Common markers: .products-grid, .product-item, a.product-item-link, .price-box .price
  const magentoItems = $(
    "li.product-item, .products-grid li.item, .products.list.items li.item"
  ).toArray();
  if (magentoItems.length) {
    for (const el of magentoItems) {
      const item = $(el);
      const link = item.find("a.product-item-link").first();
      const href = link.attr("href");
      const name = normalizeWhitespace(link.text() || "");
      if (!href || !name) continue;

      let productUrl: string;
      try {
        productUrl = toAbsoluteUrl(href, baseUrl);
      } catch {
        continue;
      }

      const img = item.find("img.product-image-photo, img.photo, img").first();
      const imgSrc =
        img.attr("src") ||
        img.attr("data-src") ||
        img.attr("data-original") ||
        img.attr("data-lazy-src") ||
        img.attr("srcset")?.split(",")?.pop()?.trim()?.split(" ")?.[0] ||
        null;
      const imageUrl = imgSrc ? toAbsoluteUrl(imgSrc, baseUrl) : null;

      // Prefer special price if present, else regular price
      const priceTextRaw = normalizeWhitespace(
        item
          .find(".special-price .price, .price-box .price, .price")
          .first()
          .text() || ""
      );
      const priceText = extractCurrencyFromText(priceTextRaw);

      results.push({
        name,
        price: priceText,
        compareAtPrice: null,
        discountPercent: null,
        vendor: null,
        productType: null,
        tags: null,
        sku: null,
        availability: null,
        variantsCount: null,
        variants: null,
        productUrl,
        imageUrl,
      });
    }

    if (results.length) return results;
  }

  // WooCommerce / custom WP product grids (e.g., sstoncricket.com)
  // Common markers: .products-grid/.products container, .product tile, .price/.amount elements.
  const wcItems = $(".products-grid .product, .products .product").toArray();
  if (wcItems.length) {
    const currencyRegex =
      /(?:USD|CAD|AUD|NZD|EUR|GBP|INR|JPY)\s*[\d,.]+|[$€£₹]\s*[\d,.]+/gi;

    for (const el of wcItems) {
      const item = $(el);

      const name =
        normalizeWhitespace(
          item
            .find(
              ".woocommerce-loop-product__title, .product-title, .product-name, h3, h2"
            )
            .first()
            .text() || ""
        ) || "";

      // Pick most likely permalink from links inside the card.
      const hrefCandidates = item
        .find("a")
        .map((_, a) => $(a).attr("href"))
        .get()
        .filter(
          (h): h is string => typeof h === "string" && h.trim().length > 0
        );

      const href =
        hrefCandidates.find((h) => {
          const s = h.toLowerCase();
          if (s === "#" || s.startsWith("javascript:")) return false;
          if (s.includes("/my-account") || s.includes("/cart")) return false;
          if (s.includes("add-to-cart")) return false;
          if (s.includes("wishlist") || s.includes("compare")) return false;
          return (
            s.endsWith(".html") ||
            s.includes("/product/") ||
            s.includes("post_type=product")
          );
        }) ??
        hrefCandidates.find((h) => h.toLowerCase().endsWith(".html")) ??
        null;

      if (!href || !name) continue;

      let productUrl: string;
      try {
        productUrl = toAbsoluteUrl(href, baseUrl);
      } catch {
        continue;
      }

      const priceTextRaw = normalizeWhitespace(
        item
          .find(".price, .woocommerce-Price-amount, .amount")
          .first()
          .text() || ""
      );
      const tokens = priceTextRaw.match(currencyRegex) ?? [];
      const price =
        tokens.length > 0
          ? normalizeWhitespace(tokens[tokens.length - 1])
          : null;

      const img = item.find("img").first();
      const imgSrc =
        img.attr("src") ||
        img.attr("data-src") ||
        img.attr("data-original") ||
        img.attr("data-lazy-src") ||
        img.attr("srcset")?.split(",")?.pop()?.trim()?.split(" ")?.[0] ||
        null;
      const imageUrl = imgSrc ? toAbsoluteUrl(imgSrc, baseUrl) : null;

      results.push({
        name,
        price,
        compareAtPrice: null,
        discountPercent: null,
        vendor: null,
        productType: null,
        tags: null,
        sku: null,
        availability: null,
        variantsCount: null,
        variants: null,
        productUrl,
        imageUrl,
      });
    }

    if (results.length) return results;
  }

  // Try Shopify-first selectors, then broader patterns
  const anchors = $(
    'a[href*="/products/"], a[href*="/product/"], a[href*="/p/"], a[href*="/item/"]'
  )
    .toArray()
    .slice(0, 2000);

  const currencyRegex =
    /(?:USD|CAD|AUD|NZD|EUR|GBP|INR|JPY)\s*[\d,.]+|[$€£₹]\s*[\d,.]+/i;

  for (const el of anchors) {
    const a = $(el);
    const href = a.attr("href");
    if (!href) continue;

    let productUrl: string;
    try {
      productUrl = toAbsoluteUrl(href, baseUrl);
    } catch {
      continue;
    }

    if (!looksLikeProductUrl(productUrl)) continue;

    const card = a.closest("article, li, div, section");

    const title =
      normalizeWhitespace(a.attr("title") ?? "") ||
      normalizeWhitespace(a.text()) ||
      normalizeWhitespace(card.find("h1,h2,h3,h4").first().text());

    // Price: first currency-like token in the card text
    const cardText = normalizeWhitespace(
      card.text() || a.parent().text() || ""
    );
    const priceMatch = cardText.match(currencyRegex);
    const price = priceMatch ? normalizeWhitespace(priceMatch[0]) : null;

    const img = card.find("img").first();
    const imgSrc =
      img.attr("src") ||
      img.attr("data-src") ||
      img.attr("data-original") ||
      img.attr("data-lazy-src") ||
      img.attr("srcset")?.split(",")?.pop()?.trim()?.split(" ")?.[0] ||
      null;
    const imageUrl = imgSrc ? toAbsoluteUrl(imgSrc, baseUrl) : null;

    if (!title && !price) continue;

    results.push({
      name:
        title ||
        normalizeWhitespace(
          new URL(productUrl).pathname.split("/").pop() ?? ""
        ),
      price,
      compareAtPrice: null,
      discountPercent: null,
      vendor: null,
      productType: null,
      tags: null,
      sku: null,
      availability: null,
      variantsCount: null,
      variants: null,
      productUrl,
      imageUrl,
    });
  }

  return results;
}

function dedupeProducts(products: ScrapedProduct[]): ScrapedProduct[] {
  const seen = new Set<string>();
  const out: ScrapedProduct[] = [];
  for (const p of products) {
    // Normalize for dedupe: strip hash and common tracking params.
    let key = p.productUrl.replace(/#.*$/, "");
    try {
      const u = new URL(key);
      const dropParams = new Set([
        "utm_source",
        "utm_medium",
        "utm_campaign",
        "utm_term",
        "utm_content",
        "gclid",
        "fbclid",
        "msclkid",
      ]);
      for (const k of Array.from(u.searchParams.keys())) {
        if (dropParams.has(k)) u.searchParams.delete(k);
      }
      key = u.toString();
    } catch {
      // ignore
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function findNextPageUrl(html: string, baseUrl: string): string | null {
  const $ = cheerio.load(html);

  const candidates = [
    // Generic / SEO pagination
    $('link[rel="next"]').attr("href"),
    // WooCommerce
    $("a.next.page-numbers").attr("href"),
    $("a.page-numbers.next").attr("href"),
    // Magento
    $(
      'a.pages-item-next, a.action.next, a[title="Next"], a[aria-label="Next"]'
    ).attr("href"),
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);

  if (candidates.length === 0) return null;
  try {
    return toAbsoluteUrl(candidates[0], baseUrl);
  } catch {
    return null;
  }
}

function isLikelyShopifyCollectionUrl(u: URL): boolean {
  // Common Shopify collection URL: /collections/<handle>(/...)?
  return /^\/collections\/[^/]+(\/.*)?$/.test(u.pathname);
}

function applyMoneyFormat(amount: number, moneyFormat: string | null): string {
  const amountStr = amount.toFixed(2);
  if (!moneyFormat) return amountStr;

  // Shopify money formats look like: "₹{{amount}}" or "${{amount}}"
  const tokenRegex = /\{\{\s*amount[^}]*\}\}/g;
  if (!tokenRegex.test(moneyFormat)) return amountStr;
  return normalizeWhitespace(
    stripHtmlTags(moneyFormat.replace(tokenRegex, amountStr))
  );
}

function parseMoneyNumber(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function formatShopifyPrice(
  variants: Array<{ price?: string }> | undefined,
  moneyFormat: string | null
): string | null {
  if (!variants || variants.length === 0) return null;
  const nums = variants
    .map((v) => (typeof v.price === "string" ? Number(v.price) : NaN))
    .filter((n) => Number.isFinite(n));
  if (nums.length === 0) return null;
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  return min === max
    ? applyMoneyFormat(min, moneyFormat)
    : `From ${applyMoneyFormat(min, moneyFormat)}`;
}

function computeShopifyCompareAtAndDiscount(
  variants:
    | Array<{
        price?: string;
        compare_at_price?: string | null;
      }>
    | undefined,
  moneyFormat: string | null
): { compareAtPrice: string | null; discountPercent: string | null } {
  if (!variants || variants.length === 0) {
    return { compareAtPrice: null, discountPercent: null };
  }

  let bestCompareAt: number | null = null;
  let bestDiscount: number | null = null;

  for (const v of variants) {
    const price = parseMoneyNumber(v.price);
    const compareAt = parseMoneyNumber(v.compare_at_price);
    if (price == null || compareAt == null) continue;
    if (compareAt <= price || compareAt <= 0) continue;

    const pct = ((compareAt - price) / compareAt) * 100;
    if (bestDiscount == null || pct > bestDiscount) bestDiscount = pct;
    if (bestCompareAt == null || compareAt > bestCompareAt)
      bestCompareAt = compareAt;
  }

  return {
    compareAtPrice:
      bestCompareAt == null
        ? null
        : applyMoneyFormat(bestCompareAt, moneyFormat),
    discountPercent:
      bestDiscount == null ? null : `${Math.round(bestDiscount)}%`,
  };
}

async function tryShopifyMoneyFormat(origin: string): Promise<string | null> {
  // Shopify exposes store meta at /meta.json on most stores.
  // Example: {"money_format":"₹{{amount}}","currency":"INR",...}
  try {
    const res = await fetch(`${origin}/meta.json`, {
      redirect: "follow",
      headers: {
        "user-agent":
          "Mozilla/5.0 (compatible; EcommerceScraper/1.0; +https://example.invalid)",
        accept: "application/json,text/plain,*/*",
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("application/json")) return null;
    const data = (await res.json().catch(() => null)) as {
      money_format?: unknown;
    } | null;
    const mf = data?.money_format;
    return typeof mf === "string" && mf.trim() ? mf : null;
  } catch {
    return null;
  }
}

async function tryShopifyCollectionProductsJson(
  inputUrl: URL,
  options: { maxPages: number; maxProducts: number }
): Promise<ScrapedProduct[] | null> {
  if (!isLikelyShopifyCollectionUrl(inputUrl)) return null;

  // Strip trailing slash; do not include search params/hash.
  const collectionPath = inputUrl.pathname.replace(/\/$/, "");
  const limit = 250;
  const maxPages = options.maxPages;

  const moneyFormat = await tryShopifyMoneyFormat(inputUrl.origin);

  const out: ScrapedProduct[] = [];
  const seenHandle = new Set<string>();

  for (let page = 1; page <= maxPages; page++) {
    const jsonUrl = `${inputUrl.origin}${collectionPath}/products.json?limit=${limit}&page=${page}`;

    let res: Response;
    try {
      res = await fetch(jsonUrl, {
        redirect: "follow",
        headers: {
          "user-agent":
            "Mozilla/5.0 (compatible; EcommerceScraper/1.0; +https://example.invalid)",
          accept: "application/json,text/plain,*/*",
        },
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      return null;
    }

    if (!res.ok) return null;

    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("application/json")) return null;

    const data = (await res
      .json()
      .catch(() => null)) as ShopifyProductsJson | null;
    if (!data || !Array.isArray(data.products)) return null;

    if (data.products.length === 0) break;

    for (const p of data.products) {
      if (!p || typeof p !== "object") continue;
      if (!p.handle || typeof p.handle !== "string") continue;
      if (seenHandle.has(p.handle)) continue;
      seenHandle.add(p.handle);

      const imageUrlRaw =
        p.image?.src ||
        (Array.isArray(p.images)
          ? p.images.find((i) => i?.src)?.src
          : undefined) ||
        null;

      const variants = p.variants ?? [];
      const isInStock = variants.some((v) => v.available === true);
      const availability = variants.length
        ? isInStock
          ? "in_stock"
          : "out_of_stock"
        : null;

      const sku =
        variants
          .map((v) => v.sku)
          .find((s) => typeof s === "string" && s.trim())
          ?.trim() ?? null;

      const variantTitles = variants
        .map((v) =>
          typeof v.title === "string" ? normalizeWhitespace(v.title) : ""
        )
        .filter((t) => t && t.toLowerCase() !== "default title");

      const { compareAtPrice, discountPercent } =
        computeShopifyCompareAtAndDiscount(variants, moneyFormat);

      out.push({
        name: normalizeWhitespace(p.title || p.handle),
        price: formatShopifyPrice(variants, moneyFormat),
        compareAtPrice,
        discountPercent,
        vendor:
          typeof p.vendor === "string" && p.vendor.trim()
            ? normalizeWhitespace(p.vendor)
            : null,
        productType:
          typeof p.product_type === "string" && p.product_type.trim()
            ? normalizeWhitespace(p.product_type)
            : null,
        tags:
          typeof p.tags === "string" && p.tags.trim()
            ? p.tags
                .split(",")
                .map((t) => normalizeWhitespace(t))
                .filter(Boolean)
            : null,
        sku,
        availability,
        variantsCount: variants.length || null,
        variants: variantTitles.length ? variantTitles : null,
        productUrl: `${inputUrl.origin}/products/${p.handle}`,
        imageUrl: imageUrlRaw
          ? toAbsoluteUrl(imageUrlRaw, inputUrl.origin)
          : null,
      });
    }

    // If we got fewer than limit, we're likely done.
    if (data.products.length < limit) break;

    // Safety cap
    if (out.length >= options.maxProducts) break;
  }

  return out.length ? out : null;
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as {
    url?: string;
    maxPages?: unknown;
    maxProducts?: unknown;
  } | null;
  const rawUrl = body?.url?.trim();

  if (!rawUrl) {
    return NextResponse.json({ error: "Missing url" }, { status: 400 });
  }

  const maxPages = clampInt(
    body?.maxPages,
    DEFAULT_MAX_PAGES,
    1,
    HARD_MAX_PAGES
  );
  const maxProducts = clampInt(
    body?.maxProducts,
    DEFAULT_MAX_PRODUCTS,
    1,
    HARD_MAX_PRODUCTS
  );

  let inputUrl: URL;
  try {
    inputUrl = new URL(rawUrl);
  } catch {
    return NextResponse.json({ error: "Invalid URL" }, { status: 400 });
  }

  if (inputUrl.protocol !== "http:" && inputUrl.protocol !== "https:") {
    return NextResponse.json({ error: "URL must be http(s)" }, { status: 400 });
  }

  // Shopify fast-path: /collections/<handle>/products.json is the most accurate source.
  const shopifyProducts = await tryShopifyCollectionProductsJson(inputUrl, {
    maxPages,
    maxProducts,
  });
  if (shopifyProducts) {
    const products = dedupeProducts(shopifyProducts).slice(0, maxProducts);
    return NextResponse.json({
      sourceUrl: inputUrl.toString(),
      count: products.length,
      products,
      method: "shopify_products_json",
      pagesScraped: Math.min(maxPages, Math.ceil(products.length / 250) || 1),
      maxPages,
      maxProducts,
    });
  }

  // HTML scraping (with simple pagination for common category pages)
  const all: ScrapedProduct[] = [];
  const seenPage = new Set<string>();

  let pageUrl = inputUrl.toString();
  let baseUrl = inputUrl.toString();
  let pagesScraped = 0;

  while (pageUrl && pagesScraped < maxPages) {
    if (seenPage.has(pageUrl)) break;
    seenPage.add(pageUrl);

    let res: Response;
    try {
      res = await fetch(pageUrl, {
        redirect: "follow",
        headers: {
          "user-agent":
            "Mozilla/5.0 (compatible; EcommerceScraper/1.0; +https://example.invalid)",
          accept: "text/html,application/xhtml+xml",
        },
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      return NextResponse.json(
        { error: "Failed to fetch the URL (network/timeout)" },
        { status: 502 }
      );
    }

    if (!res.ok) {
      return NextResponse.json(
        { error: `Upstream returned ${res.status}` },
        { status: 502 }
      );
    }

    const contentType = res.headers.get("content-type") || "";
    if (!contentType.includes("text/html")) {
      return NextResponse.json(
        { error: "URL did not return HTML" },
        { status: 400 }
      );
    }

    const html = await res.text();
    baseUrl = res.url || pageUrl;

    const fromJsonLd = extractFromJsonLd(html, baseUrl);
    const fromDom = fromJsonLd.length
      ? []
      : extractFromDomHeuristics(html, baseUrl);
    const pageProducts = [...fromJsonLd, ...fromDom];

    all.push(...pageProducts);
    pagesScraped += 1;

    // Stop early if we've already got plenty.
    if (all.length >= maxProducts) break;

    const next = findNextPageUrl(html, baseUrl);
    if (!next) break;
    pageUrl = next;
  }

  const products = dedupeProducts(all).slice(0, maxProducts);

  return NextResponse.json({
    sourceUrl: baseUrl,
    count: products.length,
    products,
    method: pagesScraped > 1 ? "html_paginated" : "html",
    pagesScraped,
    maxPages,
    maxProducts,
  });
}
