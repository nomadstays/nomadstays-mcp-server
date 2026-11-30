/**
 * What a price can be compared with, for an AI agent to quote in its own words
 * ("one calendar month EUR 1,420; the same stay on Airbnb EUR 1,840, checked 9 Nov").
 *
 * Mirrors the website's rules (nomadstayscom26 Helpers/PriceComparison.cs) so an agent is never
 * given a claim the site itself would not show. Stay Partners are never asked for another
 * platform's price:
 *   - source "airbnb": Airbnb's total for the same stay and length of stay, fetched weekly by
 *     NomadHangfire26's AirbnbPriceSync. Dropped once it is more than 45 days old.
 *   - source "booking": Booking.com's total for the same stay and length of stay, checked by Nomad
 *     Stays staff. Dropped once it is more than 90 days old.
 *   - no source: a figure typed in by a site admin with no record of where it came from. The
 *     site shows it as a bare "Save X%"; an agent gets nothing, because it cannot be checked.
 * A comparison is only returned when our price is lower.
 */

export const AIRBNB_MAX_AGE_DAYS = 45;
export const BOOKING_MAX_AGE_DAYS = 90;

export interface PriceComparison {
    /** Who the other price is from. */
    source: 'Airbnb' | 'Booking.com';
    /** One sentence saying exactly what is being compared. */
    description: string;
    /** The other price, in the same currency as the offer's price. */
    price: number;
    priceCurrency: string;
    /** Whole-number saving against the other price. */
    savingPercent: number;
    /** Date the other price was checked (YYYY-MM-DD), when known. */
    checkedOn?: string;
    /** Where the other price can be checked, when known. */
    url?: string;
}

function isHttpUrl(url: unknown): url is string {
    if (typeof url !== 'string' || !url.trim()) return false;
    try {
        const u = new URL(url.trim());
        return u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
        return false;
    }
}

export function resolvePriceComparison(
    ourPrice: number | null | undefined,
    comparisonPrice: number | null | undefined,
    currency: string,
    source: string | null | undefined,
    checkedOn: Date | string | null | undefined,
    url: string | null | undefined,
    now: Date = new Date(),
): PriceComparison | undefined {
    const ours = Number(ourPrice);
    const theirs = Number(comparisonPrice);
    if (!(ours > 0) || !(theirs > ours)) return undefined;

    const savingPercent = Math.round((100 * (theirs - ours)) / theirs);
    if (savingPercent <= 0) return undefined;

    const checked = checkedOn ? new Date(checkedOn) : null;
    const checkedValid = checked !== null && !Number.isNaN(checked.getTime());
    const base = {
        price: Math.round(theirs * 100) / 100,
        priceCurrency: currency,
        savingPercent,
        ...(checkedValid ? { checkedOn: checked!.toISOString().substring(0, 10) } : {}),
        ...(isHttpUrl(url) ? { url: url.trim() } : {}),
    };

    switch ((source ?? '').trim().toLowerCase()) {
        case 'airbnb': {
            if (!checkedValid) return undefined;
            const ageDays = (now.getTime() - checked!.getTime()) / 86_400_000;
            if (ageDays > AIRBNB_MAX_AGE_DAYS) return undefined;
            return {
                source: 'Airbnb',
                description:
                    "Airbnb's checkout total for the same stay, one guest, same length of stay, on the date checked. Airbnb prices vary by date.",
                ...base,
            };
        }
        case 'booking': {
            if (!checkedValid) return undefined;
            const ageDays = (now.getTime() - checked!.getTime()) / 86_400_000;
            if (ageDays > BOOKING_MAX_AGE_DAYS) return undefined;
            return {
                source: 'Booking.com',
                description:
                    "Booking.com's total price for the same stay and length of stay, checked by Nomad Stays staff on the date shown. Booking.com prices vary by date.",
                ...base,
            };
        }
        default:
            return undefined;
    }
}

/** "7 nights", "14 nights", "21 nights" or "1 calendar month" (a stored tier of 28+ days). */
export function lengthOfStayLabel(days: number | null | undefined): string | undefined {
    const d = Number(days);
    if (!(d > 0)) return undefined;
    return d >= 28 ? '1 calendar month' : `${d} nights`;
}
