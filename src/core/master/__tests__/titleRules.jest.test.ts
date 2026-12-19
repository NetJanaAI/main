import { departmentFromTitle, seniorityFromTitle } from '../titleRules';
import { parseRow } from '../rows';

describe('department and seniority from a job title', () => {
    it.each([
        ['Chief Technology Officer', 'Engineering', 'C-Level'],
        ['Founder & CEO', null, 'Founder'],
        ['Managing Director', null, 'C-Level'],
        ['Vice President - Sales', 'Sales', 'VP'],
        ['AVP, Human Resources', 'Human Resources', 'VP'],
        ['Associate Director, Finance', 'Finance', 'Director'],
        ['Head of Talent Acquisition', 'Human Resources', 'Head'],
        ['Assistant Manager - Procurement', 'Procurement', 'Manager'],
        ['Sr. Service Engineer at Sales Corp', 'Engineering', 'Senior'],
        ['Team Lead, Data Analytics', 'Data & Analytics', 'Lead'],
        ['Software Developer', 'Engineering', null],
        ['Product Marketing Manager', 'Marketing', 'Manager'],
        ['Product Owner', 'Product', null],
        ['IT Infrastructure Manager', 'IT', 'Manager'],
        ['Lead Generation Specialist', 'Sales', null],
        ['Executive Assistant to the CEO', null, null],
        ['Graduate Trainee', null, 'Entry'],
        ['Consultant', 'Consulting', null],
        ['Cabin Supervisor', null, 'Lead'],
        ['Senior Oracle DBA', 'IT', 'Senior'],
        ['Vice-President, Business-Development', 'Sales', 'VP'],
        ['Lead-Generation Executive', 'Sales', null],
        ['Co-Founder', null, 'Founder'],
        ['Pre-Sales Manager', 'Sales', 'Manager'],
        ['Ninja', null, null],
        ['', null, null],
    ])('reads "%s"', (title, department, seniority) => {
        expect([departmentFromTitle(title), seniorityFromTitle(title)]).toEqual([department, seniority]);
    });

    it('fills only what the file leaves empty, and does not raise the completeness score', () => {
        const row = { name: 'Asha', email: 'asha@acme.example', jobTitle: 'Director of Marketing' };
        expect(parseRow(row)).toMatchObject({ contact: { department: 'Marketing', seniority: 'Director', correctness_score: 0.333 } });
        expect(parseRow({ ...row, department: 'Brand', seniority: 'L7' })).toMatchObject({ contact: { department: 'Brand', seniority: 'L7' } });
    });
});
