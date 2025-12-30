"use client";

import { useMemo, useState } from "react";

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

function csvEscape(value: string): string {
  // RFC4180-ish: wrap if contains comma/newline/quote; quotes are doubled.
  if (!/[,"\n\r]/.test(value)) return value;
  return `"${value.replaceAll('"', '""')}"`;
}

function productsToCsv(products: ScrapedProduct[]): string {
  const header = [
    "Product name",
    "Vendor",
    "Product type",
    "Tags",
    "Availability",
    "Price",
    "Compare at price",
    "Discount",
    "SKU",
    "Variants count",
    "Variants",
    "Product page URL",
    "Product image",
  ].join(",");
  const rows = products.map((p) =>
    [
      csvEscape(p.name),
      csvEscape(p.vendor ?? ""),
      csvEscape(p.productType ?? ""),
      csvEscape(p.tags?.join(" | ") ?? ""),
      csvEscape(
        p.availability === "in_stock"
          ? "In stock"
          : p.availability === "out_of_stock"
          ? "Sold out"
          : ""
      ),
      csvEscape(p.price ?? ""),
      csvEscape(p.compareAtPrice ?? ""),
      csvEscape(p.discountPercent ?? ""),
      csvEscape(p.sku ?? ""),
      csvEscape(p.variantsCount == null ? "" : String(p.variantsCount)),
      csvEscape(p.variants?.join(" | ") ?? ""),
      csvEscape(p.productUrl),
      csvEscape(p.imageUrl ?? ""),
    ].join(",")
  );
  return [header, ...rows].join("\n");
}

function downloadTextFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export default function Home() {
  const [url, setUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [products, setProducts] = useState<ScrapedProduct[]>([]);

  const canDownload = products.length > 0;

  const csvFilename = useMemo(() => {
    try {
      const host = sourceUrl ? new URL(sourceUrl).hostname : "products";
      const stamp = new Date().toISOString().replaceAll(":", "-").slice(0, 19);
      return `${host}-products-${stamp}.csv`;
    } catch {
      return "products.csv";
    }
  }, [sourceUrl]);

  async function onScrape() {
    setError(null);
    setSourceUrl(null);
    setProducts([]);

    const trimmed = url.trim();
    if (!trimmed) {
      setError("Paste a category/collection URL first.");
      return;
    }

    setLoading(true);
    try {
      const res = await fetch("/api/scrape", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: trimmed }),
      });
      const data = (await res.json()) as
        | { error: string }
        | { sourceUrl: string; count: number; products: ScrapedProduct[] };

      if (!res.ok || "error" in data) {
        setError(
          "error" in data ? data.error : `Request failed (${res.status})`
        );
        return;
      }

      setSourceUrl(data.sourceUrl);
      setProducts(data.products);

      if (data.products.length === 0) {
        setError(
          "No products found. Try a different collection/category URL or a Shopify /collections/... page."
        );
      }
    } catch {
      setError("Failed to scrape (network error).");
    } finally {
      setLoading(false);
    }
  }

  function onDownloadCsv() {
    if (!canDownload) return;
    const csv = productsToCsv(products);
    downloadTextFile(csvFilename, csv, "text/csv;charset=utf-8");
  }

  return (
    <div className="min-h-screen bg-zinc-50 text-zinc-900 dark:bg-black dark:text-zinc-50">
      <main className="mx-auto w-full max-w-5xl px-6 py-12">
        <div className="mb-8">
          <h1 className="text-2xl font-semibold tracking-tight text-center">
            Ecommerce Product Scraper
          </h1>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row">
          <input
            className="w-full rounded-lg border border-zinc-200 bg-white px-4 py-3 text-sm outline-none ring-0 placeholder:text-zinc-400 focus:border-zinc-400 dark:border-white/15 dark:bg-white/5"
            placeholder="https://example.com/collections/shoes"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onScrape();
            }}
          />
          <button
            className="rounded-lg bg-zinc-900 px-5 py-3 text-sm font-medium text-white hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-white dark:text-black dark:hover:bg-zinc-100"
            onClick={onScrape}
            disabled={loading}
          >
            {loading ? "Scraping…" : "Scrape"}
          </button>
          <button
            className="rounded-lg border border-zinc-300 bg-white px-5 py-3 text-sm font-medium text-zinc-900 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-white/15 dark:bg-white/5 dark:text-zinc-50 dark:hover:bg-white/10"
            onClick={onDownloadCsv}
            disabled={!canDownload}
          >
            Download CSV
          </button>
        </div>

        {error ? (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-200">
            {error}
          </div>
        ) : null}

        {sourceUrl ? (
          <div className="mt-4 text-xs text-zinc-600 dark:text-zinc-400">
            Source:{" "}
            <a
              href={sourceUrl}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2"
            >
              {sourceUrl}
            </a>
            {" · "}
            {products.length} product{products.length === 1 ? "" : "s"}
          </div>
        ) : null}

        <div className="mt-6 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm dark:border-white/15 dark:bg-white/5">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead className="sticky top-0 z-10 bg-zinc-50 text-xs text-zinc-600 dark:bg-black dark:text-zinc-300">
                <tr>
                  <th className="px-4 py-3">Product</th>
                  <th className="px-4 py-3">Availability</th>
                  <th className="px-4 py-3">Price</th>
                  <th className="hidden px-4 py-3 md:table-cell">Variants</th>
                  <th className="px-4 py-3">Link</th>
                </tr>
              </thead>
              <tbody>
                {products.length === 0 ? (
                  <tr>
                    <td
                      className="px-4 py-6 text-sm text-zinc-500 dark:text-zinc-400"
                      colSpan={5}
                    >
                      {loading
                        ? "Scraping products…"
                        : "No results yet. Paste a URL and click Scrape."}
                    </td>
                  </tr>
                ) : (
                  products.map((p) => (
                    <tr
                      key={p.productUrl}
                      className="border-t border-zinc-200 align-top odd:bg-white even:bg-zinc-50 hover:bg-zinc-100/60 dark:border-white/10 dark:odd:bg-white/3 dark:even:bg-white/6 dark:hover:bg-white/9"
                    >
                      <td className="px-4 py-3">
                        <div className="flex items-start gap-3">
                          {p.imageUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={p.imageUrl}
                              alt=""
                              className="h-11 w-11 flex-none rounded-lg object-cover ring-1 ring-zinc-200 dark:ring-white/10"
                              loading="lazy"
                              referrerPolicy="no-referrer"
                            />
                          ) : (
                            <div className="h-11 w-11 flex-none rounded-lg bg-zinc-100 ring-1 ring-zinc-200 dark:bg-white/10 dark:ring-white/10" />
                          )}
                          <div className="min-w-0">
                            <div
                              className="max-w-[520px] truncate font-medium text-zinc-950 dark:text-zinc-50"
                              title={p.name}
                            >
                              {p.name}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-600 dark:text-zinc-400">
                              <span
                                className="truncate"
                                title={p.vendor ?? undefined}
                              >
                                {p.vendor ?? "—"}
                              </span>
                              <span className="text-zinc-400 dark:text-zinc-500">
                                •
                              </span>
                              <span
                                className="truncate"
                                title={p.productType ?? undefined}
                              >
                                {p.productType ?? "—"}
                              </span>
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {p.availability === "in_stock" ? (
                          <span className="inline-flex items-center rounded-full bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-200 dark:ring-emerald-500/30">
                            In stock
                          </span>
                        ) : p.availability === "out_of_stock" ? (
                          <span className="inline-flex items-center rounded-full bg-zinc-100 px-2 py-1 text-xs font-medium text-zinc-700 ring-1 ring-inset ring-zinc-200 dark:bg-white/10 dark:text-zinc-200 dark:ring-white/15">
                            Sold out
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex flex-col gap-1">
                          <div className="font-semibold">{p.price ?? "—"}</div>
                          {p.compareAtPrice || p.discountPercent ? (
                            <div className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400">
                              {p.compareAtPrice ? (
                                <span className="line-through">
                                  {p.compareAtPrice}
                                </span>
                              ) : null}
                              {p.discountPercent ? (
                                <span className="rounded-full bg-emerald-50 px-2 py-0.5 font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-200 dark:ring-emerald-500/30">
                                  {p.discountPercent} off
                                </span>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      </td>
                      <td className="hidden px-4 py-3 md:table-cell">
                        {p.variantsCount != null ? (
                          <div className="min-w-[220px]">
                            <div className="font-medium">
                              {p.variantsCount} variant
                              {p.variantsCount === 1 ? "" : "s"}
                            </div>
                            {p.variants?.length ? (
                              <div className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
                                {p.variants.slice(0, 3).join(" · ")}
                                {p.variants.length > 3 ? " …" : ""}
                              </div>
                            ) : null}
                          </div>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <a
                          href={p.productUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-900 hover:bg-zinc-50 dark:border-white/15 dark:bg-white/5 dark:text-zinc-50 dark:hover:bg-white/10"
                        >
                          Open
                        </a>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </main>
    </div>
  );
}
