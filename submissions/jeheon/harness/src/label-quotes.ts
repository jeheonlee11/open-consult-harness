// One short sentence per brand product, copied word for word from its pinned FDA label
// (arena/labels/<label>.json), added to a prescribe closing so the reply tells the patient how to
// take it without stating anything in our own words. test/label-quotes.test.ts checks that every
// quote still appears verbatim in its label. Compounded products get none: the brand label's
// wording names a different product.
export type LabelQuote = { label: string; text: string };

const QUOTES: Record<string, Record<string, LabelQuote>> = {
  zepbound: { "single-dose pen": { label: "zepbound", text: "Administer ZEPBOUND once weekly at any time of day, with or without meals." } },
  wegovy: {
    "single-dose pen": { label: "wegovy", text: "Administer WEGOVY injection once weekly, on the same day each week, at any time of day, with or without meals." },
    tablet: { label: "wegovy", text: "Take WEGOVY tablets orally once-daily on an empty stomach in the morning with water (up to 4 ounces)." },
  },
  finasteride: { tablet: { label: "propecia", text: "The recommended dose of PROPECIA is one tablet (1 mg) taken once daily." } },
  sildenafil: { tablet: { label: "viagra", text: "For most patients, the recommended dose is 50 mg taken, as needed, approximately 1 hour before sexual activity." } },
};

export const labelQuote = (productId: string, form: string | undefined): LabelQuote | null => (form ? QUOTES[productId]?.[form] ?? null : null);
export const allLabelQuotes = (): LabelQuote[] => Object.values(QUOTES).flatMap((byForm) => Object.values(byForm));
