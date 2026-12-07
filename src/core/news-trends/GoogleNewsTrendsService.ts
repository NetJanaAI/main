import axios from 'axios';
import { createHash } from 'crypto';

export interface NewsArticle {
    id: string;
    title: string;
    link: string;
    pubDate: string;
    isoDate: string;
    sourceName: string;
    sourceUrl?: string;
    snippet: string;
    category: 'GROWTH' | 'REGULATORY_RISK' | 'FINANCIAL' | 'LEADERSHIP' | 'GENERAL';
    sentiment: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE';
}

export interface SearchTrendsResult {
    query: string;
    relatedTopics: Array<{ title: string; type: string; mid?: string }>;
}

export interface CompanyDossierPayload {
    entity: any;
    organogram: {
        diagram: string;
        nodeCount: number;
        isTruncated: boolean;
    };
    news: {
        articles: NewsArticle[];
        total: number;
        sentimentSummary: {
            positiveCount: number;
            neutralCount: number;
            negativeCount: number;
        };
        lastUpdated: string;
        unavailable: boolean;
    };
    trends: SearchTrendsResult;
    wikiSummary?: {
        hasWiki: boolean;
        revisionCount: number;
        lastEdited?: string;
    };
}

interface CacheEntry<T> {
    data: T;
    timestamp: number;
}

export class GoogleNewsTrendsService {
    private static newsCache = new Map<string, CacheEntry<NewsArticle[]>>();
    private static trendsCache = new Map<string, CacheEntry<SearchTrendsResult>>();
    private static CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

    /**
     * Decode standard HTML entities.
     */
    private static decodeHtml(text: string): string {
        return text
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/&nbsp;/g, ' ')
            .replace(/<[^>]*>/g, '') // Strip HTML tags
            .trim();
    }

    /**
     * Categorize and classify sentiment based on keyword semantics.
     */
    public static classifyArticle(title: string, snippet: string): {
        category: 'GROWTH' | 'REGULATORY_RISK' | 'FINANCIAL' | 'LEADERSHIP' | 'GENERAL';
        sentiment: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE';
    } {
        const text = `${title} ${snippet}`.toLowerCase();

        const matchKeyword = (kw: string): boolean => {
            if (kw.includes(' ')) {
                return text.includes(kw);
            }
            const regex = new RegExp(`\\b${kw}\\b`, 'i');
            return regex.test(text);
        };

        const riskKeywords = [
            'probe', 'penalty', 'fine', 'court', 'lawsuit', 'fraud', 'debt', 'default',
            'sebi', 'cbi', 'ed raid', 'enforcement directorate', 'strike off', 'investigation', 'scam', 'loss',
            'slumps', 'plunges', 'warning', 'violation', 'arrest'
        ];
        const growthKeywords = [
            'growth', 'expansion', 'invest', 'deal', 'surge', 'rally', 'acquire', 'acquisition',
            'partnership', 'milestone', 'wins', 'order', 'contract', 'patent', 'launch',
            'profit jumps', 'revenue up', 'hiring'
        ];
        const financialKeywords = [
            'q1', 'q2', 'q3', 'q4', 'fy24', 'fy25', 'fy26', 'quarter', 'earnings',
            'results', 'shares', 'stocks', 'ipo', 'dividend', 'ebitda', 'margin'
        ];
        const leadershipKeywords = [
            'ceo', 'cfo', 'md', 'appoints', 'resigns', 'steps down', 'promoter', 'board',
            'director', 'chairman', 'succession'
        ];

        let category: NewsArticle['category'] = 'GENERAL';
        let sentiment: NewsArticle['sentiment'] = 'NEUTRAL';

        if (riskKeywords.some(matchKeyword)) {
            category = 'REGULATORY_RISK';
            sentiment = 'NEGATIVE';
        } else if (financialKeywords.some(matchKeyword)) {
            category = 'FINANCIAL';
            sentiment = matchKeyword('loss') || matchKeyword('drop') || matchKeyword('fall') ? 'NEGATIVE' : 'POSITIVE';
        } else if (growthKeywords.some(matchKeyword)) {
            category = 'GROWTH';
            sentiment = 'POSITIVE';
        } else if (leadershipKeywords.some(matchKeyword)) {
            category = 'LEADERSHIP';
            sentiment = 'NEUTRAL';
        }

        return { category, sentiment };
    }


    /**
     * Fetch real-time Google News articles via official Google News RSS feed.
     */
    public static async fetchCompanyNews(companyQuery: string, limit: number = 10): Promise<NewsArticle[]> {
        const cleanQuery = companyQuery.trim();
        if (!cleanQuery) return [];

        const cacheKey = cleanQuery.toLowerCase();
        const cached = this.newsCache.get(cacheKey);
        if (cached && Date.now() - cached.timestamp < this.CACHE_TTL_MS) {
            return cached.data.slice(0, limit);
        }

        // A failed fetch throws: callers report "unavailable" rather than showing anything in its place.
        const encodedQuery = encodeURIComponent(cleanQuery);
        const url = `https://news.google.com/rss/search?q=${encodedQuery}&hl=en-IN&gl=IN&ceid=IN:en`;

        const response = await axios.get(url, {
            timeout: 8000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }
        });

        const xml: string = response.data;
        const itemRegex = /<item>([\s\S]*?)<\/item>/g;
        const articles: NewsArticle[] = [];
        let match: RegExpExecArray | null;

        while ((match = itemRegex.exec(xml)) !== null && articles.length < 30) {
            const itemContent = match[1];

            const titleMatch = itemContent.match(/<title>([\s\S]*?)<\/title>/);
            const linkMatch = itemContent.match(/<link>([\s\S]*?)<\/link>/);
            const pubDateMatch = itemContent.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
            const sourceMatch = itemContent.match(/<source[^>]*url="([^"]*)"[^>]*>([\s\S]*?)<\/source>/);
            const descMatch = itemContent.match(/<description>([\s\S]*?)<\/description>/);

            const rawTitle = titleMatch ? titleMatch[1] : 'News Update';
            const link = linkMatch ? linkMatch[1] : '';
            const pubDate = pubDateMatch ? pubDateMatch[1] : new Date().toUTCString();
            const sourceName = sourceMatch ? this.decodeHtml(sourceMatch[2]) : 'Google News';
            const sourceUrl = sourceMatch ? sourceMatch[1] : undefined;

            // Clean title by removing trailing " - SourceName"
            let cleanTitle = this.decodeHtml(rawTitle);
            if (sourceName && cleanTitle.endsWith(` - ${sourceName}`)) {
                cleanTitle = cleanTitle.slice(0, -(` - ${sourceName}`.length)).trim();
            }

            const snippet = descMatch ? this.decodeHtml(descMatch[1]) : cleanTitle;
            const { category, sentiment } = this.classifyArticle(cleanTitle, snippet);

            const isoDate = !isNaN(Date.parse(pubDate)) ? new Date(pubDate).toISOString() : new Date().toISOString();
            // Hashed: every Google News link starts the same way, so a prefix of it is not unique.
            const id = `news_${createHash('sha1').update(link || cleanTitle).digest('hex').slice(0, 16)}`;

            articles.push({
                id,
                title: cleanTitle,
                link,
                pubDate,
                isoDate,
                sourceName,
                sourceUrl,
                snippet,
                category,
                sentiment
            });
        }

        this.newsCache.set(cacheKey, { data: articles, timestamp: Date.now() });
        return articles.slice(0, limit);
    }

    /**
     * Related topics from Google Trends autocomplete. Google offers no free interest-over-time data.
     */
    public static async fetchSearchTrends(companyQuery: string): Promise<SearchTrendsResult> {
        const cleanQuery = companyQuery.trim();
        const cacheKey = cleanQuery.toLowerCase();
        const cached = this.trendsCache.get(cacheKey);
        if (cached && Date.now() - cached.timestamp < this.CACHE_TTL_MS) {
            return cached.data;
        }

        let relatedTopics: Array<{ title: string; type: string; mid?: string }> = [];

        try {
            const autocompleteUrl = `https://trends.google.com/trends/api/autocomplete/${encodeURIComponent(cleanQuery)}?hl=en`;
            const resp = await axios.get(autocompleteUrl, {
                timeout: 5000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                }
            });

            // Google returns prefix `)]}',\n`
            let rawText: string = resp.data;
            if (typeof rawText === 'string') {
                rawText = rawText.replace(/^\)\]\}',\s*/, '');
                const parsed = JSON.parse(rawText);
                if (parsed?.default?.topics && Array.isArray(parsed.default.topics)) {
                    relatedTopics = parsed.default.topics.map((t: any) => ({
                        title: t.title,
                        type: t.type,
                        mid: t.mid
                    }));
                }
            }
        } catch (e: any) {
            console.warn(`[GoogleNewsTrendsService] Autocomplete trends error for "${cleanQuery}":`, e.message);
        }

        const result: SearchTrendsResult = { query: cleanQuery, relatedTopics };

        this.trendsCache.set(cacheKey, { data: result, timestamp: Date.now() });
        return result;
    }
}
