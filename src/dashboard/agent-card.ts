/**
 * <agent-card> Web Component.
 * Renders a single agent card with state badge, meta, indicators, actions.
 * Exposes update(agent, context) for in-place patching without DOM teardown.
 *
 * Usage:
 *   const card = document.createElement('agent-card');
 *   card.render(agent, { unread, indicators, selected, proxies });
 *   list.appendChild(card);
 *   // Later, for in-place update:
 *   card.update(agent, { unread, indicators, selected, proxies });
 */

import { icon } from '/dashboard/assets/icons.ts';
import { state } from '/dashboard/assets/state.ts';

// ── Utilities ──

function esc(s) {
  if (!s) return '';
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

function proxyWarning(proxyId, proxies) {
  const proxy = (proxies || []).find(p => p.proxyId === proxyId);
  if (!proxy || proxy.versionMatch !== false) return '';
  const ver = proxy.version ? ` (${esc(proxy.version)})` : '';
  return ` <span class="version-mismatch" title="Proxy version${ver} does not match orchestrator. Restart the proxy.">${icon.alertTriangle(12)} stale proxy</span>`;
}

function getEngineConfig(engine) {
  return (state.engineConfigs || []).find(c => c.name === engine) || null;
}

function hasHook(agent, hookName) {
  // Check agent-level override first, then engine config
  if (agent[hookName]) return true;
  const cfg = getEngineConfig(agent.engine);
  return cfg && !!cfg[hookName];
}

export function buildActionsHtml(agent) {
  const activeIdle = agent.state === 'active' || agent.state === 'idle';
  const suspendedFailed = agent.state === 'suspended' || agent.state === 'failed';
  const transitioning = agent.state === 'spawning' || agent.state === 'suspending' || agent.state === 'resuming';
  const isVoid = agent.state === 'void';
  let html = '';
  if (activeIdle) {
    if (hasHook(agent, 'hookCompact')) html += '<button data-action="compact">Compact</button>';
    if (hasHook(agent, 'hookReload')) html += '<button data-action="reload">Reload</button>';
    html += '<button class="danger" data-action="recycle" title="Write handoff snapshot, kill, spawn fresh with new SESSION_ID (context wiped, persona kept)">Recycle</button>';
    html += '<button class="secondary" data-action="unwedge" title="Send Esc Esc C-c C-c Enter to break stuck Claude dialogs (rewind, exit-confirm) or zsh continuation prompts. Stateless — no impact on healthy agents.">Unwedge</button>';
    if (hasHook(agent, 'hookExit')) html += '<button data-action="exit">Exit</button>';
    html += `<button class="danger" data-action="kill">Kill</button>`;
    if (agent.tmuxSession) html += `<button class="secondary" data-copy-tmux="tmux attach -t ${esc(agent.tmuxSession)}">Copy tmux</button>`;
  } else if (suspendedFailed) {
    html = '<button data-action="resume">Resume</button><button class="danger" data-action="destroy">Destroy</button>';
  } else if (transitioning) {
    html = '<button class="danger" data-action="kill">Kill</button>';
  } else if (isVoid) {
    html = '<button data-action="spawn">Spawn</button><button class="danger" data-action="destroy">Destroy</button>';
  }
  if (agent.engine === 'claude' && !transitioning) {
    const current = agent.route || 'seat';
    html += ROUTE_BUTTONS.filter(r => r.route !== current).map(r =>
      `<button class="secondary" data-action="route/${r.route}" title="${r.title} The conversation is kept.">${r.label}</button>`
    ).join('');
    if (current !== 'seat') {
      html += `<button class="secondary" data-action="route-model" title="Pick the model this agent uses on ${esc(current)} from its next restart.">Model</button>`;
    }
  }
  if (activeIdle) {
    // Merge custom buttons from agent record + engine config (agent takes priority)
    const merged = {};
    const cfg = getEngineConfig(agent.engine);
    if (cfg?.customButtons) {
      try { Object.assign(merged, JSON.parse(cfg.customButtons)); } catch {}
    }
    if (agent.customButtons) {
      try { Object.assign(merged, JSON.parse(agent.customButtons)); } catch {}
    }
    const btnNames = Object.keys(merged);
    if (btnNames.length > 0) {
      html += btnNames.map(b =>
        `<button class="secondary" data-action="custom/${esc(b)}">${esc(b)}</button>`
      ).join('');
    }
  }
  return html;
}

// Switching takes effect on the agent's next restart.
const ROUTE_BUTTONS = [
  { route: 'seat', label: 'Use seat', name: 'the seat', title: 'Go back to the seat on the next restart.' },
  { route: 'gateway', label: 'Use gateway', name: 'the LLM gateway', title: 'Run through the LLM gateway instead of the seat from the next restart.' },
  { route: 'openrouter', label: 'Use OpenRouter', name: 'OpenRouter', title: 'Run through OpenRouter instead of the seat from the next restart.' },
];

function buildIndicatorsHtml(indicators) {
  if (!indicators || !indicators.length) return '';
  const inner = indicators.map(ind => {
    let html = '<span class="indicator-badge ' + esc(ind.style) + '">' + esc(ind.badge) + '</span>';
    if (ind.actions) {
      html += Object.keys(ind.actions).map(a =>
        '<button class="indicator-action" data-action="indicator/' + esc(ind.id) + '/' + esc(a) + '">' + esc(a) + '</button>'
      ).join('');
    }
    return html;
  }).join('');
  return '<div class="indicator-badges">' + inner + '</div>';
}

function buildMetaHtml(agent, proxies) {
  const modelStr = [agent.engine, agent.model, agent.thinking].filter(Boolean).join(' ');
  const accountSpan = agent.account ? `<span title="account: ${esc(agent.account)}">acct: ${esc(agent.account)}</span>` : '';
  const routeBadge = ROUTE_BUTTONS.find(r => r.route === agent.route && r.route !== 'seat');
  const routeSpan = routeBadge ? `<span title="Runs through ${routeBadge.name}, not the seat (from its next restart)">via ${esc(agent.route)}${agent.routeModel ? ` · ${esc(agent.routeModel)}` : ''}</span>` : '';
  return `<span>${esc(modelStr)}</span>${accountSpan}${routeSpan}${agent.proxyId ? `<span title="proxy: ${esc(agent.proxyId)}">${esc(agent.proxyId)}${proxyWarning(agent.proxyId, proxies)}</span>` : ''}`;
}

function decisionBadgeHtml(count) {
  const n = count || 0;
  return n > 0 ? `<span class="decision-badge" title="${n} decision${n === 1 ? '' : 's'} waiting on you">${n} waiting</span>` : '';
}

// ── Component ──

export class AgentCard extends HTMLElement {
  /** Full render — sets innerHTML from scratch. Used on initial creation. */
  render(agent, ctx) {
    this.className = `agent-card${ctx.selected ? ' selected' : ''}`;
    this.dataset.agent = agent.name;
    this.setAttribute('tabindex', '0');
    this.setAttribute('draggable', 'true');

    const unreadCount = ctx.unread || 0;
    const unreadBadge = unreadCount > 0 ? `<span class="unread-badge">${unreadCount}</span>` : '';
    const decisionBadge = decisionBadgeHtml(ctx.decisions);
    const failureInfo = agent.state === 'failed' && agent.failureReason
      ? `<div class="agent-failure" title="${esc(agent.failureReason)}">${esc(agent.failureReason)}</div>` : '';

    const starred = JSON.parse(localStorage.getItem('starredAgents') || '{}');
    const isStarred = !!starred[agent.name];

    const indicatorBadges = (ctx.indicators || []).map(ind => {
      const cls = ind.style || 'info';
      return `<span class="indicator-badge ${cls}">${esc(ind.badge)}</span>`;
    }).join('');

    this.innerHTML = `
      <div class="agent-header">
        <button class="agent-star${isStarred ? ' starred' : ''}" data-star-agent="${esc(agent.name)}" title="Star agent">
          ${isStarred ? icon.starFilled(14) : icon.star(14)}
        </button>
        ${agent.icon ? `<span class="agent-icon">${esc(agent.icon)}</span>` : ''}
        <span class="agent-name">${esc(agent.name)}${unreadBadge}${decisionBadge}</span>
        <span class="agent-badges"><span class="state-badge state-${agent.state}">${agent.state}</span>${indicatorBadges}</span>
      </div>
      <div class="agent-meta">${buildMetaHtml(agent, ctx.proxies)}</div>
      ${failureInfo}
      <div class="drag-handle" title="Drag to reorder or move to group">${icon.gripVertical(14)}</div>
    `;
  }

  /** In-place patch — updates sub-elements without DOM teardown. */
  update(agent, ctx) {
    // Star
    const starBtn = this.querySelector('.agent-star');
    if (starBtn) {
      const starred = JSON.parse(localStorage.getItem('starredAgents') || '{}');
      const isStarred = !!starred[agent.name];
      starBtn.className = `agent-star${isStarred ? ' starred' : ''}`;
      starBtn.innerHTML = isStarred ? icon.starFilled(14) : icon.star(14);
    }
    // Icon
    let iconEl = this.querySelector('.agent-icon');
    if (agent.icon) {
      if (!iconEl) {
        iconEl = document.createElement('span');
        iconEl.className = 'agent-icon';
        const nameEl2 = this.querySelector('.agent-name');
        if (nameEl2) nameEl2.before(iconEl);
      }
      iconEl.textContent = agent.icon;
    } else if (iconEl) {
      iconEl.remove();
    }
    // State badge
    const badge = this.querySelector('.state-badge');
    if (badge) {
      badge.className = `state-badge state-${agent.state}`;
      badge.textContent = agent.state;
    }
    // Name + unread
    const nameEl = this.querySelector('.agent-name');
    if (nameEl) {
      const unreadCount = ctx.unread || 0;
      const unreadBadge = unreadCount > 0 ? `<span class="unread-badge">${unreadCount}</span>` : '';
      nameEl.innerHTML = `${esc(agent.name)}${unreadBadge}${decisionBadgeHtml(ctx.decisions)}`;
    }
    // Meta
    const meta = this.querySelector('.agent-meta');
    if (meta) meta.innerHTML = buildMetaHtml(agent, ctx.proxies);
    // Failure
    let failEl = this.querySelector('.agent-failure');
    if (agent.state === 'failed' && agent.failureReason) {
      if (!failEl) {
        failEl = document.createElement('div');
        failEl.className = 'agent-failure';
        const m = this.querySelector('.agent-meta');
        if (m) m.after(failEl);
      }
      failEl.title = agent.failureReason;
      failEl.textContent = agent.failureReason;
    } else if (failEl) {
      failEl.remove();
    }
    // Badges (state + indicators) — inline in header
    const badgesEl = this.querySelector('.agent-badges');
    if (badgesEl) {
      const inds = ctx.indicators || [];
      const indicatorHtml = inds.map(ind => {
        const cls = ind.style || 'info';
        return `<span class="indicator-badge ${cls}">${esc(ind.badge)}</span>`;
      }).join('');
      badgesEl.innerHTML = `<span class="state-badge state-${agent.state}">${agent.state}</span>${indicatorHtml}`;
    }
    // Selected
    this.classList.toggle('selected', !!ctx.selected);
  }
}

customElements.define('agent-card', AgentCard);
