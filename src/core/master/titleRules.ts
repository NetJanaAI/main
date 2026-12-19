// Department and seniority read from a job title. A title that matches nothing is left empty rather than guessed.

// First match wins, so the narrower areas come before the broad ones ("Sales Engineer" is Sales).
const DEPARTMENTS: [string, RegExp][] = [
    ['Human Resources', /\b(hr|hrbp|human resources?|talent|recruit\w*|people (operations|partner|officer)|learning (and|&) development)\b/],
    ['Legal', /\b(legal|counsel|company secretary|compliance)\b/],
    ['Procurement', /\b(procurement|purchas\w*|sourcing|vendor management)\b/],
    ['Finance', /\b(finance|financial|accountant|accounting|accounts (payable|receivable|manager|executive)|audit\w*|treasury|tax|cfo|controller)\b/],
    ['Marketing', /\b(marketing|brand|seo|content|communications?|cmo|demand generation)\b/],
    ['Sales', /\b(sales|business development|account (manager|executive|director)|pre ?sales|lead generation|revenue|cro)\b/],
    ['Customer Support', /\b(customer (support|success|service|care)|technical support|help ?desk|service desk)\b/],
    ['Data & Analytics', /\b(data|analytics|business intelligence|machine learning|ai|ml)\b/],
    ['Project Management', /\b(project|program(me)?|delivery|scrum|pmo)\b/],
    ['Product', /\bproduct\b/],
    ['Design', /\b(designer|ux|ui|user experience|creative)\b/],
    ['IT', /\b(it|information technology|infrastructure|network|systems? admin\w*|dba|security|cio|ciso)\b/],
    ['Engineering', /\b(engineer\w*|developer|software|architect|technology|technical|devops|programmer|qa|cto|r&d)\b/],
    ['Consulting', /\b(consultant|consulting|advisory|advisor)\b/],
    ['Operations', /\b(operations?|supply chain|logistics|production|manufacturing|plant|quality|facilit\w+|admin\w*|coo)\b/],
];

// Most senior first: "Assistant Vice President" is VP and "Senior Manager" is Manager.
const SENIORITIES: [string, RegExp][] = [
    ['Founder', /\b(co ?founder|founder|proprietor|business owner)\b|^owner$/],
    ['C-Level', /\b(chief [a-z&]+( [a-z&]+)? officer|ceo|cfo|cto|coo|cmo|cio|chro|cro|ciso|managing director|(?<!vice )president)\b/],
    ['VP', /\b(vice president|vp|svp|evp|avp)\b/],
    ['Director', /\bdirector\b/],
    ['Head', /\bhead\b(?! ?hunt)/],
    ['Manager', /\b(manager|mgr)\b/],
    ['Lead', /\b(lead(?! generation)|supervisor)\b/],
    ['Senior', /\b(senior|sr|principal|staff)\b/],
    ['Entry', /\b(intern|trainee|apprentice|junior|jr|fresher|graduate)\b/],
];

// The employer often trails the title ("Engineer at Sales Corp") and must not be read as part of it.
function role(title: string): string {
    const text = title.toLowerCase().split(/ at | @ |\|/)[0].replace(/[.\-–—_]/g, ' ').replace(/\s+/g, ' ').trim();
    // An assistant to a senior person holds neither their department nor their level.
    return /\b(assistant|secretary) to\b|\bexecutive assistant\b/.test(text) ? '' : text;
}

const firstMatch = (rules: [string, RegExp][], title: string) => {
    const text = role(title);
    return (text && rules.find(([, pattern]) => pattern.test(text))?.[0]) || null;
};

export const departmentFromTitle = (title: string): string | null => firstMatch(DEPARTMENTS, title);
export const seniorityFromTitle = (title: string): string | null => firstMatch(SENIORITIES, title);
