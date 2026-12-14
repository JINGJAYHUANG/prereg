// Jira REST calls. UI and agent calls run as the current user (people act under their own permissions);
// issue-property writes and the trigger run as the app. Prereg calls only Atlassian APIs.

import api, { route } from '@forge/api';

export const PROP_KEY = 'prereg';
const requester = (asApp) => (asApp ? api.asApp() : api.asUser());

async function parse(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 300) };
  }
}

const errorText = (body, status) => (body.errorMessages ?? []).concat(Object.values(body.errors ?? {})).join(' ') || `HTTP ${status}`;
const FIELDS = ['summary', 'status', 'project', 'issuetype', 'created'];

export function itemOut(issue) {
  const f = issue.fields ?? {};
  return {
    key: issue.key,
    id: String(issue.id),
    summary: f.summary ?? issue.key,
    status: f.status?.name ?? '',
    done: f.status?.statusCategory?.key === 'done',
    projectKey: f.project?.key ?? null,
    issueType: f.issuetype?.name ?? '',
    created: f.created ?? null,
    prop: issue.properties?.[PROP_KEY] ?? null,
  };
}

export async function searchItems(jql, { asApp = false, max = 100 } = {}) {
  const out = [];
  let nextPageToken;
  try {
    do {
      const res = await requester(asApp).requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jql, fields: FIELDS, properties: [PROP_KEY], maxResults: Math.min(100, max - out.length), ...(nextPageToken ? { nextPageToken } : {}) }),
      });
      if (!res.ok) {
        const body = await parse(res);
        console.log(`jira search failed ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
        return { ok: false, status: res.status, items: out, error: errorText(body, res.status) };
      }
      const data = await res.json();
      for (const issue of data.issues ?? []) out.push(itemOut(issue));
      nextPageToken = data.nextPageToken;
    } while (nextPageToken && out.length < max);
    return { ok: true, items: out };
  } catch (error) {
    console.log(`jira search failed: ${error?.message ?? error}`);
    return { ok: false, status: 0, items: out, error: error?.message ?? 'Jira search failed.' };
  }
}

export async function getItem(key, { asApp = false } = {}) {
  try {
    const res = await requester(asApp).requestJira(route`/rest/api/3/issue/${String(key)}?fields=${FIELDS.join(',')}&properties=${PROP_KEY}`);
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, item: itemOut(await res.json()) };
  } catch (error) {
    console.log(`getItem ${key} failed: ${error?.message ?? error}`);
    return { ok: false, status: 0 };
  }
}

export async function setProperty(key, value) {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${String(key)}/properties/${PROP_KEY}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    });
    if (!res.ok) console.log(`setProperty ${key} failed ${res.status}`);
    return { ok: res.ok, status: res.status };
  } catch (error) {
    console.log(`setProperty ${key} failed: ${error?.message ?? error}`);
    return { ok: false, status: 0 };
  }
}

export async function createItem({ projectKey, summary, description }) {
  try {
    const post = (issueType) => api.asUser().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { project: { key: projectKey }, issuetype: { name: issueType }, summary: String(summary).slice(0, 250), ...(description ? { description: adfParagraphs(description) } : {}) } }),
    });
    let res = await post('Task');
    if (!res.ok && res.status === 400) res = await post('Story');
    if (!res.ok) {
      const body = await parse(res);
      return { ok: false, status: res.status, error: errorText(body, res.status) };
    }
    const created = await res.json();
    return { ok: true, key: created.key, id: String(created.id) };
  } catch (error) {
    console.log(`createItem failed: ${error?.message ?? error}`);
    return { ok: false, status: 0, error: error?.message ?? 'Jira request failed.' };
  }
}

export async function addComment(key, text, { asApp = false } = {}) {
  try {
    const res = await requester(asApp).requestJira(route`/rest/api/3/issue/${String(key)}/comment`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: adfParagraphs(text) }),
    });
    return { ok: res.ok, status: res.status };
  } catch (error) {
    console.log(`addComment ${key} failed: ${error?.message ?? error}`);
    return { ok: false, status: 0 };
  }
}

export async function deleteItem(key) {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${String(key)}`, { method: 'DELETE' });
    return { ok: res.ok || res.status === 404, status: res.status };
  } catch (error) {
    console.log(`deleteItem ${key} failed: ${error?.message ?? error}`);
    return { ok: false, status: 0 };
  }
}

export async function listProjects() {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/project/search?maxResults=100&orderBy=name`);
    if (!res.ok) {
      console.log(`listProjects failed ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return [];
    }
    const data = await res.json();
    return (data.values ?? []).map((p) => ({ key: p.key, name: p.name }));
  } catch (error) {
    console.log(`listProjects failed: ${error?.message ?? error}`);
    return [];
  }
}

/** Whether the current user holds a Jira permission on one work item (for example EDIT_ISSUES). */
export async function hasIssuePermission(issueKey, permission) {
  const key = String(issueKey ?? '').trim();
  if (!key) return false;
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?issueKey=${key}&permissions=${permission}`);
    if (!res.ok) return false;
    const body = await res.json();
    return Boolean(body.permissions?.[permission]?.havePermission);
  } catch (error) {
    console.log(`permission check ${permission} for issue ${key} failed: ${error?.message ?? error}`);
    return false;
  }
}

/** Whether the current user holds a Jira permission on a project (for example DELETE_ISSUES). */
export async function hasProjectPermission(projectKey, permission) {
  const key = String(projectKey ?? '').trim();
  if (!key) return false;
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?projectKey=${key}&permissions=${permission}`);
    if (!res.ok) return false;
    const body = await res.json();
    return Boolean(body.permissions?.[permission]?.havePermission);
  } catch (error) {
    console.log(`permission check ${permission} for project ${key} failed: ${error?.message ?? error}`);
    return false;
  }
}

/** Whether the current user holds a global Jira permission (for example ADMINISTER). */
export async function hasGlobalPermission(permission) {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=${permission}`);
    if (!res.ok) return false;
    const body = await res.json();
    return Boolean(body.permissions?.[permission]?.havePermission);
  } catch (error) {
    console.log(`global permission check ${permission} failed: ${error?.message ?? error}`);
    return false;
  }
}

export function adfParagraphs(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  return { type: 'doc', version: 1, content: lines.map((line) => ({ type: 'paragraph', content: [{ type: 'text', text: line }] })) };
}
