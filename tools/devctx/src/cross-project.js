import fs from 'node:fs';
import path from 'node:path';
import { loadIndexForQuery } from './index.js';
import { smartSearch } from './tools/smart-search.js';
import { smartRead } from './tools/smart-read.js';
import { projectRoot } from './utils/paths.js';

const CROSS_PROJECT_CONFIG_FILE = '.devctx-projects.json';

export const loadCrossProjectConfig = (root = projectRoot) => {
  const configPath = path.join(root, CROSS_PROJECT_CONFIG_FILE);
  
  if (!fs.existsSync(configPath)) {
    return null;
  }

  try {
    const content = fs.readFileSync(configPath, 'utf8');
    return JSON.parse(content);
  } catch {
    return null;
  }
};

export const discoverRelatedProjects = (root = projectRoot) => {
  const config = loadCrossProjectConfig(root);
  if (!Array.isArray(config?.projects)) return [];

  const projects = [];
  const names = new Set();
  const paths = new Set();

  for (const project of config.projects) {
    if (!project || typeof project.path !== 'string' || typeof project.name !== 'string') continue;
    const projectPath = path.isAbsolute(project.path)
      ? project.path
      : path.resolve(root, project.path);

    if (!fs.existsSync(projectPath)) continue;
    let canonical;
    try { canonical = fs.realpathSync(projectPath); } catch { continue; }
    if (names.has(project.name) || paths.has(canonical)) continue;
    names.add(project.name); paths.add(canonical);

    const indexPath = path.join(projectPath, '.devctx/index.json');
    const hasIndex = fs.existsSync(indexPath);

    projects.push({
      name: project.name,
      path: projectPath,
      type: project.type || 'related',
      description: project.description || '',
      hasIndex,
    });
  }

  return projects;
};

export const searchAcrossProjects = async (query, options = {}) => {
  const {
    root = projectRoot,
    intent = 'implementation',
    maxResultsPerProject = 5,
    includeProjects = null,
    excludeProjects = null,
    maxProjects = 50,
  } = options;

  const relatedProjects = discoverRelatedProjects(root);
  
  const projectsToSearch = relatedProjects.filter(p => {
    if (process.env.DEVCTX_INDEX_DIR && p.path !== projectRoot) return false;
    if (includeProjects && !includeProjects.includes(p.name)) return false;
    if (excludeProjects && excludeProjects.includes(p.name)) return false;
    return true;
  });

  const results = [];
  const failures = [];
  const limit = Math.max(1, Math.min(500, Number(maxProjects) || 50));
  const words = new Set(String(query).toLowerCase().split(/[^\p{L}\p{N}_.-]+/u));
  projectsToSearch.sort((a,b) => Number(words.has(b.name.toLowerCase())) - Number(words.has(a.name.toLowerCase())));
  const selected = projectsToSearch.slice(0, limit);
  for (const project of selected) {
    try {
      const searchResult = await smartSearch({
        query,
        cwd: project.path,
        _indexRoot: project.path,
        _returnAllTopFiles: true,
        intent,
        maxFiles: maxResultsPerProject,
      });

      if (searchResult.error || searchResult.success === false) { failures.push(project.name); continue; }
      if (searchResult.topFiles && searchResult.topFiles.length > 0) {
        results.push({
          project: project.name,
          projectPath: project.path,
          projectType: project.type,
          matches: searchResult.topFiles.length,
          results: searchResult.topFiles.map(r => ({
            ...r,
            projectName: project.name,
            file: path.relative(project.path, r.file).replace(/\\/g, '/'),
            absolutePath: r.file,
          })),
        });
      }
    } catch {
      failures.push(project.name);
    }
  }

  Object.defineProperty(results, 'coverage', { value: {
    eligible: projectsToSearch.length, searched: selected.length - failures.length,
    skipped: projectsToSearch.length - selected.length, failed: failures.length,
    complete: failures.length === 0 && projectsToSearch.length === selected.length,
    failedProjects: failures.slice(0, 20),
  } });
  return results;
};

export const readAcrossProjects = async (fileRefs, root = projectRoot) => {
  const relatedProjects = discoverRelatedProjects(root);
  const projectMap = new Map(relatedProjects.map(p => [p.name, p]));

  const results = [];

  for (const ref of fileRefs) {
    const project = projectMap.get(ref.project);
    if (!project) {
      results.push({
        project: ref.project,
        file: ref.file,
        error: 'Project not found',
      });
      continue;
    }

    try {
      const readResult = await smartRead({
        filePath: ref.file,
        mode: ref.mode || 'outline',
        cwd: project.path,
      });

      results.push({
        project: ref.project,
        projectPath: project.path,
        file: ref.file,
        ...(readResult.error ? { error: readResult.error } : {}),
        mode: readResult.mode,
        content: readResult.content,
        parser: readResult.parser,
      });
    } catch (err) {
      results.push({
        project: ref.project,
        file: ref.file,
        error: err.message,
      });
    }
  }

  return results;
};

export const findSymbolAcrossProjects = async (symbolName, root = projectRoot) => {
  const relatedProjects = discoverRelatedProjects(root).filter(p => p.hasIndex);
  const results = [];

  for (const project of relatedProjects) {
    try {
      const index = loadIndexForQuery(project.path);
      if (!index?.files) continue;

      for (const [filePath, fileInfo] of Object.entries(index.files)) {
        if (!fileInfo.symbols) continue;

        const matchingSymbols = fileInfo.symbols.filter(s => 
          s.name === symbolName || s.name.includes(symbolName)
        );

        for (const symbol of matchingSymbols) {
          results.push({
            project: project.name,
            projectPath: project.path,
            projectType: project.type,
            file: filePath,
            symbol: symbol.name,
            kind: symbol.kind,
            line: symbol.line,
            signature: symbol.signature,
          });
        }
      }
    } catch {
      continue;
    }
  }

  return results;
};

export const getCrossProjectDependencies = (root = projectRoot) => {
  const configured = discoverRelatedProjects(root);
  const projects = configured.map(({name, path, type}) => ({name, path, type}));
  const indexed = new Map();
  const missingIndexes = [];
  for (const project of configured) {
    try {
      const index = loadIndexForQuery(project.path);
      if (!index?.files) { missingIndexes.push(project.name); continue; }
      indexed.set(project.path, { project, index });
    } catch { missingIndexes.push(project.name); }
  }
  const byAbsoluteFile = new Map();
  for (const { project, index } of indexed.values()) {
    for (const rel of Object.keys(index.files)) {
      const absolute = path.resolve(project.path, rel);
      const current = byAbsoluteFile.get(absolute);
      if (!current || current.project.path.length < project.path.length) byAbsoluteFile.set(absolute, { project, rel });
    }
  }
  const edges = [];
  const seen = new Set();
  const extensions = ['.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs'];
  for (const { project, index } of indexed.values()) {
    for (const [rel, entry] of Object.entries(index.files)) {
      for (const spec of entry.imports ?? []) {
        if (typeof spec !== 'string' || !spec.startsWith('.')) continue;
        const absolute = path.resolve(project.path, path.dirname(rel), spec);
        const candidates = [absolute, ...extensions.map(ext => absolute + ext),
          ...extensions.map(ext => path.join(absolute, 'index' + ext))];
        const target = candidates.map(candidate => byAbsoluteFile.get(candidate)).find(Boolean);
        if (!target || target.project.path === project.path) continue;
        const id = JSON.stringify([project.name, rel, target.project.name, target.rel]);
        if (seen.has(id)) continue;
        seen.add(id);
        edges.push({ from: project.name, fromFile: rel, to: target.project.name, toFile: target.rel, kind: 'cross-project-import' });
      }
    }
  }
  return { projects, edges, coverage: { indexed: indexed.size, missingIndexes,
    resolution: 'relative-imports-between-configured-indexes', complete: false,
    note: 'Package aliases and unresolved imports are not proof of no dependency.' } };
};

export const getCrossProjectStats = (root = projectRoot) => {
  const relatedProjects = discoverRelatedProjects(root);
  const deps = getCrossProjectDependencies(root);

  const stats = {
    totalProjects: relatedProjects.length,
    indexedProjects: relatedProjects.filter(p => p.hasIndex).length,
    projectTypes: {},
    crossProjectImports: deps.edges.length,
    importsByProject: {},
  };

  for (const project of relatedProjects) {
    const type = project.type || 'related';
    stats.projectTypes[type] = (stats.projectTypes[type] || 0) + 1;
  }

  for (const edge of deps.edges) {
    stats.importsByProject[edge.from] = (stats.importsByProject[edge.from] || 0) + 1;
  }

  return stats;
};

export const createSampleConfig = (root = projectRoot) => {
  return {
    version: '1.0',
    projects: [
      {
        name: 'main-app',
        path: '.',
        type: 'main',
        description: 'Main application',
      },
      {
        name: 'shared-lib',
        path: '../shared-lib',
        type: 'library',
        description: 'Shared utilities library',
      },
      {
        name: 'api-service',
        path: '../api-service',
        type: 'service',
        description: 'Backend API service',
      },
    ],
    searchDefaults: {
      maxResultsPerProject: 5,
      includeTypes: ['main', 'library', 'service'],
    },
  };
};
