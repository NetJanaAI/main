import axios from 'axios';
import { buildFeed } from '../keywordNews';
import { GoogleNewsTrendsService, NewsArticle } from '../GoogleNewsTrendsService';

const article = (link: string, isoDate: string) => ({ link, isoDate, title: link }) as NewsArticle;

describe('keyword news feed', () => {
    it('merges keywords, newest first, and names the ones that failed', async () => {
        const feed = await buildFeed(['steel', 'tenders', 'broken'], async (keyword) => {
            if (keyword === 'broken') throw new Error('timeout');
            return [
                article('https://example.com/shared', '2026-01-01T00:00:00Z'),
                article(`https://example.com/${keyword}`, keyword === 'tenders' ? '2026-03-01T00:00:00Z' : '2026-02-01T00:00:00Z'),
                article('javascript:alert(1)', '2026-04-01T00:00:00Z'),
            ];
        });
        expect(feed.articles.map((a) => a.link)).toEqual(['https://example.com/tenders', 'https://example.com/steel', 'https://example.com/shared']);
        expect(feed.articles[2].keywords).toEqual(['steel', 'tenders']);
        expect(feed.unavailable).toEqual(['broken']);
    });

    it('gives different Google News links different ids', async () => {
        const item = (n: number) => `<item><title>Story ${n}</title><link>https://news.google.com/rss/articles/${n}</link></item>`;
        const get = jest.spyOn(axios, 'get').mockResolvedValue({ data: item(1) + item(2) });
        const [first, second] = await GoogleNewsTrendsService.fetchCompanyNews('id check');
        expect(first.id).not.toEqual(second.id);
        get.mockRestore();
    });
});
