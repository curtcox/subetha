import type { PriceTable } from "@subetha/pricing";
import generatedPrices from "@subetha/pricing/prices.json";

export type PriceSku = keyof typeof generatedPrices.skus;

// The JSON loader widens each SKU's charge discriminator from "action" | "rent" to string.
export const PRICES: PriceTable = generatedPrices as PriceTable;
