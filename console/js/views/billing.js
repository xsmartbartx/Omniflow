import * as api from '../api.js';
import { h } from '../dom.js';
import { badge, card, errorBox, notice, pageHeader } from '../ui.js';

const money = (amount) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(amount);
const prettyDate = (value) => (value ? new Date(value).toLocaleDateString() : '—');

/** What the plan is tied to and where to change it: nothing is bought in OmniFlow itself. */
function planAction(data) {
  if (data.linked) {
    return h(
      'a',
      { class: 'btn btn-primary', href: data.manageUrl, target: '_blank', rel: 'noopener noreferrer' },
      data.plan.id === 'free' ? 'Upgrade in NEXORA' : 'Manage plan in NEXORA',
    );
  }
  return h(
    'div',
    {},
    h(
      'p',
      { class: 'muted' },
      'Paid plans belong to a NEXORA organisation. Continue with NEXORA to work in your organisation’s own workspace; what you built here stays in this one.',
    ),
    data.signInUrl ? h('a', { class: 'btn btn-primary', href: data.signInUrl }, 'Continue with NEXORA') : null,
  );
}

function currentPlan(data) {
  const { used, limit } = data.usage;
  const percent = Math.min(100, Math.round((used / Math.max(1, limit)) * 100));
  return card(
    'Current plan',
    h(
      'div',
      { class: 'billing-current' },
      h(
        'div',
        { class: 'billing-current-title' },
        h('strong', {}, data.plan.name),
        data.complimentary ? badge('complimentary', 'good') : null,
      ),
      h('p', { class: 'muted' }, data.plan.summary),
      h(
        'div',
        { class: 'billing-usage-line' },
        h('strong', {}, `${used.toLocaleString()} / ${limit.toLocaleString()}`),
        h('span', { class: 'muted' }, 'workflow runs this month'),
      ),
      h(
        'div',
        {
          class: 'billing-meter',
          role: 'progressbar',
          'aria-label': 'Workflow runs used this month',
          'aria-valuemin': 0,
          'aria-valuemax': limit,
          'aria-valuenow': Math.min(used, limit),
        },
        h('span', { style: { width: `${percent}%` } }),
      ),
      h(
        'div',
        { class: 'billing-usage-meta' },
        h('span', {}, `${data.usage.remaining.toLocaleString()} remaining`),
        h('span', { class: 'muted' }, `Resets ${prettyDate(data.usage.period.end)}`),
      ),
      data.currentPeriodEnd
        ? h('p', { class: 'muted' }, `Billing period ends ${prettyDate(data.currentPeriodEnd)}.`)
        : null,
      planAction(data),
    ),
  );
}

const planCard = (plan) =>
  card(
    plan.name,
    h(
      'div',
      { class: 'billing-plan-body' },
      h(
        'div',
        { class: 'billing-plan-price' },
        money(plan.monthlyUsd),
        h('span', { class: 'muted' }, plan.monthlyUsd === 0 ? ' forever' : ' / month'),
      ),
      h('p', { class: 'muted' }, plan.summary),
      h('p', {}, h('strong', {}, plan.monthlyRunLimit.toLocaleString()), ' workflow runs / month'),
      h('ul', { class: 'billing-features' }, ...plan.features.map((feature) => h('li', {}, feature))),
      plan.current ? badge('Current plan', 'good') : null,
    ),
  );

export default async function billing() {
  let data;
  try {
    data = await api.get('/v1/billing');
  } catch (error) {
    return h('div', {}, pageHeader('Plans & billing'), errorBox(error));
  }
  if (!data.metered) {
    return h(
      'div',
      {},
      pageHeader('Plans & billing'),
      notice(
        'info',
        data.enabled
          ? 'This is the operator’s own workspace. It is not on a plan and has no run limit.'
          : 'Plans are turned off on this server, so workflow runs are not limited.',
      ),
    );
  }
  return h(
    'div',
    {},
    pageHeader('Plans & billing'),
    h(
      'div',
      { class: 'grid grid-2 billing-summary-grid' },
      currentPlan(data),
      card(
        'Usage policy',
        h(
          'div',
          {},
          h(
            'p',
            {},
            'Usage is counted by non-dry-run workflow run requests accepted during the current UTC calendar month.',
          ),
          h(
            'p',
            { class: 'muted' },
            'Plans are bought, changed and cancelled in the NEXORA Console. A change usually reaches this page within a minute.',
          ),
        ),
      ),
    ),
    h('h2', { class: 'billing-section-title' }, 'Plans'),
    h('div', { class: 'grid grid-3 billing-plans' }, ...data.plans.map(planCard)),
  );
}
