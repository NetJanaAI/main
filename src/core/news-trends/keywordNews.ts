// One news feed from the keywords a tenant follows.
import { GoogleNewsTrendsService, NewsArticle } from './GoogleNewsTrendsService';

export const MAX_KEYWORDS = 25;

export type KeywordArticle = NewsArticle & { keywords: string[] };

export async function buildFeed(
    keywords: string[],
    fetchNews: (keyword: string) => Promise<NewsArticle[]> = (k) => GoogleNewsTrendsService.fetchCompanyNews(k, 10),
): Promise<{ articles: KeywordArticle[]; unavailable: string[] }> {
    const results = await Promise.allSettled(keywords.map((k) => fetchNews(k)));
    const byLink = new Map<string, KeywordArticle>();
    const unavailable: string[] = [];
    results.forEach((result, i) => {
        if (result.status === 'rejected') {
            unavailable.push(keywords[i]);
            return;
        }
        for (const article of result.value) {
            // Links come from an outside feed: only web addresses are passed on.
            if (!/^https?:\/\//i.test(article.link)) continue;
            const seen = byLink.get(article.link);
            if (seen) seen.keywords.push(keywords[i]);
            else byLink.set(article.link, { ...article, keywords: [keywords[i]] });
        }
    });
    return { articles: [...byLink.values()].sort((a, b) => b.isoDate.localeCompare(a.isoDate)), unavailable };
}
