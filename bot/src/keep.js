// The winners list: wrangler PAPER_SIGNALS = comma list of setup families (learn.js famOf). Empty = no restriction.
export const keepList = (env) => String((env && env.PAPER_SIGNALS) || "").split(",").map((s) => s.trim()).filter(Boolean);
