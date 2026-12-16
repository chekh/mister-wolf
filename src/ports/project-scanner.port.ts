import { ProjectSnapshot } from '../domain/schemas/project-scan-schema.js';

export interface ProjectScanner {
  projectDocs?(root: string): Promise<string[]>;
  scan(root: string): Promise<ProjectSnapshot>;
}
