import { App, MarkdownView, Modal, Notice, Plugin, PluginSettingTab, Setting, TFile } from 'obsidian';
import MarkdownIt from 'markdown-it';
import { exec } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import './styles.css';

const execAsync = promisify(exec);
const writeFileAsync = promisify(fs.writeFile);
const unlinkAsync = promisify(fs.unlink);

interface ConfluencePublishSettings {
  confluenceUrl: string;
  spaceKey: string;
  parentPageId: string;
  useCloudflared: boolean;
  cloudflaredPath: string;
  debugMode: boolean;
  updateExisting: boolean;
  includeImages: boolean;
  imageQuality: number;
  imageMaxWidth: number;
  apiVersion: 'v1' | 'v2';
  uploadConcurrency: number;
  uploadRetries: number;
}

const DEFAULT_SETTINGS: ConfluencePublishSettings = {
  confluenceUrl: 'https://wiki.your-corporate-domain.org',
  spaceKey: '~schachte',
  parentPageId: '',
  useCloudflared: true,
  cloudflaredPath: 'cloudflared',
  debugMode: false,
  updateExisting: true,
  includeImages: true,
  imageQuality: 85,
  imageMaxWidth: 75,
  apiVersion: 'v1',
  uploadConcurrency: 10,
  uploadRetries: 2
};

interface PublishResult {
  success: boolean;
  pageId?: string;
  pageUrl?: string;
  error?: string;
}

interface ConfluencePage {
  id?: string;
  type: string;
  title: string;
  space: {
    key: string;
  };
  body: {
    storage: {
      value: string;
      representation: string;
    };
  };
  version?: {
    number: number;
  };
  ancestors?: Array<{ id: string }>;
}

class MarkdownConverter {
  private md: any;
  private app: App | null = null;

  constructor(private settings: ConfluencePublishSettings) {
    this.md = new MarkdownIt({
      html: true,
      linkify: true,
      typographer: true,
      breaks: true,
      highlight: function (str: string, lang: string) {
        if (lang) {
          return '<pre><code class="language-' + lang + '">' + str + '</code></pre>';
        }
        return '<pre><code>' + str + '</code></pre>';
      }
    });
    this.configureMdPlugins();
  }

  setApp(app: App) {
    this.app = app;
  }

  updateSettings(settings: ConfluencePublishSettings) {
    this.settings = settings;
  }

  private debug(...args: any[]): void {
    if (this.settings.debugMode) console.log('[Confluence:Converter]', ...args);
  }

  private configureMdPlugins() {
    this.md.set({
      html: true,
      xhtmlOut: true,
      breaks: true,
      linkify: true,
      typographer: true
    });
  }

  async convert(markdown: string, file?: TFile): Promise<string> {
    let processed = await this.preprocessObsidianSyntax(markdown, file);
    let html = this.md.render(processed);
    html = await this.postprocessHTML(html, file);

    if (this.settings.debugMode) {
      this.debug('=== MARKDOWN CONVERTER DEBUG ===');
      this.debug('Original markdown:', markdown.substring(0, 500));
      this.debug('Processed markdown:', processed.substring(0, 500));
      this.debug('Raw HTML from markdown-it:', this.md.render(processed).substring(0, 1000));
      this.debug('Final HTML (first 1000 chars):', html.substring(0, 1000));

      const lines = html.split('\n');
      this.debug('HTML Line 1:', lines[0]);
      this.debug('HTML Line 2:', lines[1]);
      if (lines[1] && lines[1].length >= 7) {
        this.debug('Character at [2,7]:', lines[1].charAt(6), 'Code:', lines[1].charCodeAt(6));
        this.debug('Context around [2,7]:', lines[1].substring(0, 20));
      }
      this.debug('=== END DEBUG ===');
    }

    return html;
  }

  private async preprocessObsidianSyntax(markdown: string, file?: TFile): Promise<string> {
    let processed = markdown;

    processed = await this.processImageEmbeds(processed, file);

    processed = processed.replace(/\[\[([^\]]+)\]\]/g, (match, p1) => {
      const parts = p1.split('|');
      const link = parts[0].trim();
      const text = parts[1]?.trim() || link;

      if (!this.isImageFile(link)) {
        return `<a href="#${this.slugify(link)}">${this.escapeHtml(text)}</a>`;
      }
      return match;
    });

    processed = this.processCallouts(processed);

    processed = processed.replace(/(^|\s)#([\w-]+)/g, '$1<span style="background-color: #e1f5fe; padding: 2px 6px; border-radius: 3px; font-size: 0.9em;">#$2</span>');

    processed = processed.replace(/^(\s*)- \[([ x])\] (.+)$/gm, (match, indent, checked, text) => {
      const isChecked = checked.toLowerCase() === 'x';
      return `${indent}- ${isChecked ? '☑' : '☐'} ${text}`;
    });

    return processed;
  }

  private async processImageEmbeds(markdown: string, file?: TFile): Promise<string> {
    let processed = markdown;

    processed = processed.replace(/!\[\[([^\]]+)\]\]/g, (match, embedPath) => {
      const parts = embedPath.split('|');
      const imagePath = parts[0].trim();
      let altText = parts[1]?.trim() || imagePath;

      let widthSpec = '';
      const widthMatch = altText.match(/\bwidth=(\d+)(%)?/);
      if (widthMatch) {
        widthSpec = `|width=${widthMatch[1]}`;
        altText = altText.replace(/\s*\bwidth=\d+%?\s*/g, '').trim() || imagePath;
      }

      if (this.isImageFile(imagePath)) {
        return `![${altText}${widthSpec}](${imagePath})`;
      }
      return match;
    });

    return processed;
  }

  private processCallouts(markdown: string): string {
    const calloutRegex = /^>\s*\[!([\w]+)\]([^\n]*)((?:\n>.*)*)/gm;

    return markdown.replace(calloutRegex, (match, type, title, content) => {
      const calloutType = this.mapCalloutType(type);
      const cleanContent = content.replace(/\n>\s?/g, '\n').trim();
      const fullContent = (title + '\n' + cleanContent).trim();

      const colorMap: Record<string, string> = {
        'info': '#deebff',
        'tip': '#e3fcef',
        'warning': '#fffae6',
        'note': '#eae6ff',
        'panel': '#f4f5f7',
        'quote': '#f4f5f7'
      };

      const bgColor = colorMap[calloutType] || '#deebff';

      return `<div style="border-left: 4px solid #0052cc; background-color: ${bgColor}; padding: 12px; margin: 10px 0; border-radius: 3px;">
<strong>${type.charAt(0).toUpperCase() + type.slice(1)}:</strong> ${this.escapeHtml(fullContent).replace(/\n/g, '<br/>')}
</div>`;
    });
  }

  private async postprocessHTML(html: string, file?: TFile): Promise<string> {
    let processed = html;

    processed = this.convertCodeBlocks(processed);

    const { html: protectedHtml, macroMap } = this.protectConfluenceMacros(processed);
    processed = protectedHtml;

    processed = this.fixXhtmlCompliance(processed);
    processed = this.processImages(processed);
    processed = this.enhanceTables(processed);
    processed = this.fixLists(processed);
    processed = this.addStyling(processed);
    processed = this.removeDuplicateAttributes(processed);
    processed = this.restoreConfluenceMacros(processed, macroMap);

    return processed;
  }

  private fixXhtmlCompliance(html: string): string {
    let processed = html;

    processed = processed.replace(/<([^>]+)>/g, (match, tagContent) => {
      if (tagContent.startsWith('/') || tagContent.startsWith('!')) {
        return match;
      }

      if (tagContent.includes('CONFLUENCE_MACRO_PLACEHOLDER')) {
        return match;
      }

      if (tagContent.includes(':')) {
        return match;
      }

      const parts = tagContent.trim().split(/\s+/);
      if (parts.length === 0) return match;

      const tagName = parts[0];

      if (tagName.includes(':')) {
        return match;
      }

      let attributes = parts.slice(1).join(' ');
      attributes = this.fixAttributes(attributes);

      const voidElements = ['br', 'hr', 'img', 'input', 'meta', 'area', 'base', 'col', 'embed', 'link', 'param', 'source', 'track', 'wbr'];
      const isVoid = voidElements.includes(tagName.toLowerCase());
      const isSelfClosing = attributes.endsWith('/') || tagContent.endsWith('/');

      if (isVoid) {
        attributes = attributes.replace(/\s*\/$/, '');
        return `<${tagName}${attributes ? ' ' + attributes : ''}/>`;
      } else if (isSelfClosing) {
        attributes = attributes.replace(/\s*\/$/, '');
        return `<${tagName}${attributes ? ' ' + attributes : ''}/>`;
      } else {
        return `<${tagName}${attributes ? ' ' + attributes : ''}>`;
      }
    });

    return processed;
  }

  private fixAttributes(attributes: string): string {
    if (!attributes.trim()) return '';

    if (attributes.includes(':')) {
      return attributes;
    }

    let fixed = attributes;

    const booleanAttrs = ['checked', 'selected', 'disabled', 'readonly', 'multiple', 'hidden', 'autofocus', 'autoplay', 'controls', 'loop', 'muted'];
    booleanAttrs.forEach(attr => {
      const regex = new RegExp('\\b' + attr + '\\b(?!\\s*=)', 'gi');
      fixed = fixed.replace(regex, attr + '="' + attr + '"');
    });

    fixed = fixed.replace(/\b([a-zA-Z][a-zA-Z0-9-]*(?<!:))=([^"'][^>]*?)(?=\s+[a-zA-Z-]+=|$)/g, (match, name, value) => {
      if (name.includes(':')) return match;
      if (/[\s;:]/.test(value)) {
        return name + '="' + value.trim() + '"';
      }
      return match;
    });

    fixed = fixed.replace(/\b([a-zA-Z][a-zA-Z0-9-]*(?<!:))=([^"'\s>]+)(?=\s|$)/g, (match, name, value) => {
      if (name.includes(':')) return match;
      if (value.includes('"') || value.includes("'")) {
        return match;
      }
      return name + '="' + value + '"';
    });

    fixed = fixed.replace(/([a-zA-Z-]+)='([^']*)'/g, (match, name, val) => {
      if (name.includes(':')) return match;
      return name + '="' + val + '"';
    });

    fixed = fixed.replace(/\s+([a-zA-Z-]+)=""\s*/g, ' ');

    fixed = fixed.replace(/="([^"]*)"/g, (match, value) => {
      if (value.includes('&amp;') || value.includes('&lt;') || value.includes('&gt;')) {
        return match;
      }
      const escaped = value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      return '="' + escaped + '"';
    });

    fixed = fixed.replace(/\s+/g, ' ').trim();

    return fixed;
  }

  private processImages(html: string): string {
    let processed = html;
    const defaultMaxWidth = this.settings.imageMaxWidth || 75;

    processed = processed.replace(/<img([^>]+)\/?>(?!\s*<\/img>)/gi, (match: string, attributes: string) => {
      const srcMatch = attributes.match(/src="([^"]+)"/);
      if (!srcMatch) return match;
      const src = srcMatch[1];

      const altMatch = attributes.match(/alt="([^"]*)"/);
      let alt = altMatch ? altMatch[1] : '';

      let customWidth: string | null = null;
      let widthUnit: 'px' | '%' = '%';
      const widthMatch = alt.match(/\|width=(\d+)(px|%)?/i);
      if (widthMatch) {
        const widthValue = parseInt(widthMatch[1]);
        widthUnit = (widthMatch[2] as 'px' | '%') || '%';
        customWidth = widthUnit === 'px' ? `${widthValue}px` : `${Math.min(100, widthValue)}%`;
        alt = alt.replace(/\|width=\d+(px|%)?/gi, '').trim();
      }

      const existingStyleMatch = attributes.match(/style="([^"]*)"/);
      const existingStyle = existingStyleMatch ? existingStyleMatch[1] : '';
      const titleMatch = attributes.match(/title="([^"]*)"/);
      const title = titleMatch ? titleMatch[1] : 'Click to view full size';

      const maxWidth = customWidth || `${defaultMaxWidth}%`;

      let otherAttributes = attributes
        .replace(/src="[^"]*"/gi, '')
        .replace(/alt="[^"]*"/gi, '')
        .replace(/style="[^"]*"/gi, '')
        .replace(/title="[^"]*"/gi, '')
        .trim();

      const imgStyle = existingStyle
        ? `${existingStyle}; max-width: 100%; height: auto; display: block;`
        : 'max-width: 100%; height: auto; display: block;';

      return '<a href="' + src + '" target="_blank" style="display: inline-block; max-width: ' + maxWidth + '; cursor: zoom-in;">'
        + '<img src="' + src + '" alt="' + alt + '" style="' + imgStyle + '" title="' + title + '" ' + otherAttributes + '/>'
        + '</a>';
    });

    return processed;
  }

  private convertCodeBlocks(html: string): string {
    let processed = html;

    processed = processed.replace(
      /<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi,
      (match, code) => {
        const langMatch = match.match(/class="language-(\w+)"|class="(\w+)"|<code class="language-(\w+)"|<code class="(\w+)"/);
        let language = langMatch ? (langMatch[1] || langMatch[2] || langMatch[3] || langMatch[4]) : '';

        const languageMap: Record<string, string> = {
          'js': 'javascript',
          'ts': 'typescript',
          'py': 'python',
          'rb': 'ruby',
          'yml': 'yaml',
          'sh': 'bash',
          'shell': 'bash',
          'dockerfile': 'docker',
          'makefile': 'make',
          'objective-c': 'objc',
          'c++': 'cpp',
          'c#': 'csharp',
          'cs': 'csharp',
          'md': 'markdown'
        };

        if (language) {
          language = languageMap[language.toLowerCase()] || language.toLowerCase();
        }

        let decodedCode = code;

        if (code.includes('<span')) {
          decodedCode = code.replace(/<[^>]*>/g, '');
        }

        decodedCode = this.decodeHtmlEntities(decodedCode);

        if (language) {
          return `<ac:structured-macro ac:name="code">
<ac:parameter ac:name="language">${language}</ac:parameter>
<ac:parameter ac:name="theme">FadeToGrey</ac:parameter>
<ac:parameter ac:name="linenumbers">true</ac:parameter>
<ac:plain-text-body><![CDATA[${decodedCode}]]></ac:plain-text-body>
</ac:structured-macro>`;
        } else {
          return `<ac:structured-macro ac:name="code">
<ac:parameter ac:name="theme">FadeToGrey</ac:parameter>
<ac:parameter ac:name="linenumbers">true</ac:parameter>
<ac:plain-text-body><![CDATA[${decodedCode}]]></ac:plain-text-body>
</ac:structured-macro>`;
        }
      }
    );

    processed = processed.replace(
      /<code[^>]*>(.*?)<\/code>/gi,
      (match, content) => {
        if (match.includes('ac:') || match.includes('CDATA')) {
          return match;
        }
        return `<tt>${content}</tt>`;
      }
    );

    return processed;
  }

  private enhanceTables(html: string): string {
    let processed = html;

    processed = processed.replace(/<table>/g, '<table style="border-collapse: collapse; width: 100%;">');
    processed = processed.replace(/<thead>/g, '<thead>');
    processed = processed.replace(/<tbody>/g, '<tbody>');
    processed = processed.replace(/<th>/g, '<th style="border: 1px solid #cccccc; padding: 7px; background-color: #f0f0f0; font-weight: bold; text-align: left;">');
    processed = processed.replace(/<td>/g, '<td style="border: 1px solid #cccccc; padding: 7px;">');

    return processed;
  }

  private fixLists(html: string): string {
    let processed = html;

    processed = processed.replace(/<ul>/g, '<ul style="margin-left: 0; padding-left: 20px;">');
    processed = processed.replace(/<ol>/g, '<ol style="margin-left: 0; padding-left: 20px;">');
    processed = processed.replace(/<li>/g, '<li style="margin: 5px 0;">');

    return processed;
  }

  private addStyling(html: string): string {
    let processed = html;

    processed = processed.replace(/<h1>/g, '<h1 style="color: #172B4D; font-size: 24px; font-weight: 600; margin: 20px 0 10px 0;">');
    processed = processed.replace(/<h2>/g, '<h2 style="color: #172B4D; font-size: 20px; font-weight: 600; margin: 18px 0 8px 0;">');
    processed = processed.replace(/<h3>/g, '<h3 style="color: #172B4D; font-size: 16px; font-weight: 600; margin: 16px 0 6px 0;">');
    processed = processed.replace(/<h4>/g, '<h4 style="color: #172B4D; font-size: 14px; font-weight: 600; margin: 14px 0 4px 0;">');

    processed = processed.replace(/<p>/g, '<p style="margin: 10px 0; line-height: 1.6;">');

    processed = processed.replace(/<blockquote>/g, '<blockquote style="border-left: 3px solid #ccc; margin: 10px 0; padding-left: 10px; color: #666;">');

    processed = processed.replace(/<hr\/>/g, '<hr style="border: none; border-top: 1px solid #cccccc; margin: 20px 0;"/>');

    processed = processed.replace(/<a /g, '<a style="color: #0052CC; text-decoration: none;" ');

    return processed;
  }

  private mapCalloutType(obsidianType: string): string {
    const typeMap: Record<string, string> = {
      'note': 'info',
      'info': 'info',
      'tip': 'tip',
      'warning': 'warning',
      'danger': 'warning',
      'error': 'warning',
      'important': 'note',
      'success': 'tip',
      'question': 'info',
      'example': 'panel',
      'quote': 'quote',
      'abstract': 'info',
      'todo': 'info',
      'caution': 'warning',
      'bug': 'warning',
      'failure': 'warning'
    };

    return typeMap[obsidianType.toLowerCase()] || 'info';
  }

  private isImageFile(filename: string): boolean {
    const imageExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.svg', '.webp', '.ico'];
    const lowerFilename = filename.toLowerCase();
    return imageExtensions.some(ext => lowerFilename.endsWith(ext));
  }

  private escapeHtml(text: string): string {
    const escapeMap: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
      '/': '&#x2F;',
      '`': '&#x60;',
      '=': '&#x3D;'
    };
    return text.replace(/[&<>"'`=/]/g, (char) => escapeMap[char]);
  }

  private decodeHtmlEntities(text: string): string {
    const entities: Record<string, string> = {
      '&lt;': '<',
      '&gt;': '>',
      '&amp;': '&',
      '&quot;': '"',
      '&#39;': "'",
      '&#x27;': "'",
      '&#x2F;': '/',
      '&#x60;': '`',
      '&#x3D;': '=',
      '&nbsp;': ' '
    };

    return text.replace(/&[#\w]+;/g, (entity) => {
      return entities[entity] || entity;
    });
  }

  private slugify(text: string): string {
    return text
      .toLowerCase()
      .replace(/[^\w\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/--+/g, '-')
      .trim();
  }

  private removeDuplicateAttributes(html: string): string {
    return html.replace(/<([^>]+)>/g, (match, tagContent) => {
      if (tagContent.startsWith('/') || tagContent.startsWith('!')) {
        return match;
      }

      const tagNameMatch = tagContent.match(/^(\w+)/);
      if (!tagNameMatch) return match;

      const tagName = tagNameMatch[1];
      let remainingContent = tagContent.substring(tagName.length);

      const attributes = new Map<string, string>();

      const attrRegex = /\s+([a-zA-Z-]+)(?:="([^"]*)")?/g;
      let attrMatch;

      while ((attrMatch = attrRegex.exec(remainingContent)) !== null) {
        const attrName = attrMatch[1].toLowerCase();
        const attrValue = attrMatch[2] || '';

        if (attrName === 'style' && attributes.has('style')) {
          const existingStyle = attributes.get('style') || '';
          const combined = `${existingStyle}; ${attrValue}`.replace(/;\s*;/g, ';').trim();
          attributes.set('style', combined);
        } else {
          if (!attributes.has(attrName)) {
            attributes.set(attrName, attrValue);
          }
        }
      }

      let newTag = tagName;
      attributes.forEach((value, name) => {
        if (value) {
          newTag += ` ${name}="${value}"`;
        } else {
          newTag += ` ${name}`;
        }
      });

      if (tagContent.endsWith('/')) {
        newTag += '/';
      }

      return `<${newTag}>`;
    });
  }

  private protectConfluenceMacros(html: string): { html: string; macroMap: Map<string, string> } {
    const macroMap = new Map<string, string>();
    let macroCounter = 0;

    const macroRegex = /<ac:structured-macro[\s\S]*?<\/ac:structured-macro>/g;

    if (this.settings.debugMode) {
      this.debug('=== MACRO PROTECTION DEBUG ===');
      this.debug('Original HTML before protection:');
      this.debug(html.substring(0, 1000));
      const matches = html.match(macroRegex);
      this.debug('Found macros to protect:', matches?.length || 0);
      if (matches) {
        matches.forEach((match, i) => {
          this.debug(`Macro ${i + 1}:`, match);
        });
      }
    }

    const protectedHtml = html.replace(macroRegex, (match) => {
      const placeholder = `<!--CONFLUENCE_MACRO_PLACEHOLDER_${macroCounter++}-->`;
      macroMap.set(placeholder, match);

      if (this.settings.debugMode) {
        this.debug(`Protected macro with placeholder: ${placeholder}`);
      }

      return placeholder;
    });

    if (this.settings.debugMode) {
      this.debug('Protected HTML after macro replacement:');
      this.debug(protectedHtml.substring(0, 1000));
      this.debug('=== END MACRO PROTECTION DEBUG ===');
    }

    return { html: protectedHtml, macroMap };
  }

  private restoreConfluenceMacros(html: string, macroMap: Map<string, string>): string {
    let restored = html;

    if (this.settings.debugMode) {
      this.debug('=== MACRO RESTORATION DEBUG ===');
      this.debug('HTML before restoration:');
      this.debug(restored.substring(0, 1000));
      this.debug('Macros to restore:', macroMap.size);
    }

    macroMap.forEach((originalMacro, placeholder) => {
      if (this.settings.debugMode) {
        this.debug(`Restoring placeholder: ${placeholder}`);
        this.debug(`With original macro: ${originalMacro.substring(0, 200)}...`);
      }
      restored = restored.replace(placeholder, originalMacro);
    });

    if (this.settings.debugMode) {
      this.debug('HTML after restoration:');
      this.debug(restored.substring(0, 1000));
      this.debug('=== END MACRO RESTORATION DEBUG ===');
    }

    return restored;
  }
}

class ConfluenceService {
  private markdownConverter: MarkdownConverter;
  private app: App | null = null;

  constructor(private settings: ConfluencePublishSettings) {
    this.markdownConverter = new MarkdownConverter(settings);
  }

  setApp(app: App) {
    this.app = app;
    this.markdownConverter.setApp(app);
  }

  updateSettings(settings: ConfluencePublishSettings) {
    this.settings = settings;
    this.markdownConverter.updateSettings(settings);
  }

  private debug(...args: any[]): void {
    if (this.settings.debugMode) console.log('[Confluence:Service]', ...args);
  }

  async publishNote(title: string, content: string, file: TFile): Promise<PublishResult> {
    try {
      console.log('Starting publish for:', title);

      let existingPageId: string | null = null;
      if (this.settings.updateExisting) {
        console.log('Checking for existing page...');
        existingPageId = await this.findPageByTitle(title);
        console.log('Existing page ID:', existingPageId);
      }

      let result: PublishResult;
      let pageId: string;

      if (existingPageId) {
        pageId = existingPageId;
      } else {
        console.log('Creating new page...');
        const placeholderHtml = '<p>Uploading content...</p>';
        result = await this.createPage(title, placeholderHtml);
        if (!result.success || !result.pageId) {
          return result;
        }
        pageId = result.pageId;
      }

      let processedContent = content;
      if (this.settings.includeImages && pageId) {
        console.log('Processing images...');
        processedContent = await this.uploadAndReplaceImages(content, file, pageId);
      }

      console.log('Converting markdown to HTML...');
      const htmlContent = await this.markdownConverter.convert(processedContent, file);
      console.log('HTML content length:', htmlContent.length);
      console.log('HTML preview:', htmlContent.substring(0, 200));

      if (existingPageId) {
        console.log('Updating existing page with final content...');
        result = await this.updatePage(existingPageId, title, htmlContent);
      } else {
        console.log('Updating new page with final content...');
        result = await this.updatePage(pageId, title, htmlContent);
      }

      console.log('Publish result:', result);

      if (result.success && result.pageId) {
        result.pageUrl = `${this.settings.confluenceUrl}/pages/viewpage.action?pageId=${result.pageId}`;
        console.log('Success! Page URL:', result.pageUrl);
      } else {
        console.error('Failed to publish:', result.error);
      }

      return result;
    } catch (error: any) {
      console.error('Error publishing to Confluence:', error);
      return {
        success: false,
        error: error.message || 'Unknown error occurred'
      };
    }
  }

  async testConnection(): Promise<PublishResult> {
    try {
      const spaceCommand = this.buildCurlCommand(
        `${this.settings.confluenceUrl}/rest/api/space/${this.settings.spaceKey}`,
        'GET',
        null
      );

      console.log('Testing Confluence connection...');
      console.log('URL:', this.settings.confluenceUrl);
      console.log('Space:', this.settings.spaceKey);

      const { stdout, stderr } = await execAsync(spaceCommand);

      this.debug('Test stdout:', stdout);
      this.debug('Test stderr:', stderr);

      if (stdout.includes('<!DOCTYPE') || stdout.includes('<html')) {
        const titleMatch = stdout.match(/<title>([^<]+)<\/title>/);
        const errorTitle = titleMatch ? titleMatch[1] : 'Authentication required';
        return {
          success: false,
          error: `${errorTitle}. Run: cloudflared access login ${this.settings.confluenceUrl}`
        };
      }

      let response;
      try {
        response = JSON.parse(stdout);
      } catch (parseError) {
        console.error('Failed to parse test response:', stdout.substring(0, 500));
        return {
          success: false,
          error: 'Invalid response format. Check console for details.'
        };
      }

      console.log('Space API response:', JSON.stringify(response, null, 2));

      if (response.statusCode && response.statusCode >= 400) {
        if (response.statusCode === 404) {
          return {
            success: false,
            error: `Space "${this.settings.spaceKey}" not found. Please check your space key.`
          };
        }
        return {
          success: false,
          error: `API error ${response.statusCode}: ${response.message || 'Unknown error'}`
        };
      }

      if (response.message && !response.key) {
        return {
          success: false,
          error: `Confluence error: ${response.message}`
        };
      }

      const contentCommand = this.buildCurlCommand(
        `${this.settings.confluenceUrl}/rest/api/content?spaceKey=${this.settings.spaceKey}&limit=1`,
        'GET',
        null
      );

      const { stdout: contentStdout } = await execAsync(contentCommand);

      try {
        const contentResponse = JSON.parse(contentStdout);
        console.log('Content check response:', JSON.stringify(contentResponse, null, 2));

        if (contentResponse.statusCode && contentResponse.statusCode >= 400) {
          return {
            success: false,
            error: `Cannot access content in space: ${contentResponse.message || 'Permission denied'}`
          };
        }
      } catch (e) {
        console.log('Could not verify content access:', e);
      }

      if (response.key === this.settings.spaceKey || response.key) {
        return {
          success: true,
          error: `✅ Connected to space: ${response.name || response.key}. You have write access.`
        };
      }

      return {
        success: false,
        error: 'Could not verify space access. Check console for details.'
      };
    } catch (error: any) {
      console.error('Connection test error:', error);
      const errorMsg = error.message || error.toString();

      if (errorMsg.includes('command not found') || error.code === 'ENOENT') {
        return {
          success: false,
          error: 'cloudflared command not found. Check the path in settings.'
        };
      }

      return {
        success: false,
        error: `Connection test failed: ${errorMsg}`
      };
    }
  }

  private async findPageByTitle(title: string): Promise<string | null> {
    const url = `${this.settings.confluenceUrl}/rest/api/content`;
    const params = new URLSearchParams({
      spaceKey: this.settings.spaceKey,
      title: title,
      expand: 'version'
    });

    const command = this.buildCurlCommand(
      `${url}?${params.toString()}`,
      'GET',
      null
    );

    try {
      const { stdout } = await execAsync(command);
      const response = JSON.parse(stdout);

      if (response.results && response.results.length > 0) {
        return response.results[0].id;
      }
    } catch (error: any) {
      this.debug('Page search error:', error);
      this.debug('Search command was:', command);
    }

    return null;
  }

  private async createPage(title: string, htmlContent: string): Promise<PublishResult> {
    const page: ConfluencePage = {
      type: 'page',
      title: title,
      space: {
        key: this.settings.spaceKey
      },
      body: {
        storage: {
          value: htmlContent,
          representation: 'storage'
        }
      }
    };

    if (this.settings.parentPageId) {
      page.ancestors = [{ id: this.settings.parentPageId }];
    }

    console.log('Creating page with title:', title);
    console.log('Space key:', this.settings.spaceKey);
    console.log('HTML content length:', htmlContent.length);

    try {
      const timestamp = new Date().getTime();
      const tempJsonPath = `/tmp/confluence-payload-${timestamp}.json`;
      const jsonContent = JSON.stringify(page);

      await writeFileAsync(tempJsonPath, jsonContent, 'utf-8');

      if (this.settings.debugMode) {
        const debugPath = tempJsonPath.replace('.json', '.html');
        await writeFileAsync(debugPath, htmlContent, 'utf-8');
        this.debug('HTML content saved to:', debugPath);

        const lines = htmlContent.split('\n');
        this.debug('Total HTML lines:', lines.length);

        if (lines.length >= 73) {
          this.debug('Lines around row 73:');
          for (let i = Math.max(0, 70); i <= Math.min(lines.length - 1, 75); i++) {
            const line = lines[i];
            this.debug(`Line ${i + 1} (${line.length} chars):`, line);

            if (i === 72 && line.length >= 102) {
              this.debug(`Character at position 102: "${line[101]}" (code: ${line.charCodeAt(101)})`);
              this.debug(`Context around position 102: "${line.substring(95, 110)}"`);
            }
          }
        }

        const xhtmlIssues = [];

        const unclosedTags = htmlContent.match(/<([a-z]+)(?:\s[^>]*)?>(?!.*<\/\1>)/gi);
        if (unclosedTags) {
          xhtmlIssues.push('Potential unclosed tags found: ' + unclosedTags.slice(0, 3).join(', '));
        }

        const badSelfClosing = htmlContent.match(/<(br|hr|img|input|meta|area|base|col|embed|link|param|source|track|wbr)(?:\s[^>]*)?(?<!\/)>/gi);
        if (badSelfClosing) {
          xhtmlIssues.push('Non-self-closing void elements: ' + badSelfClosing.slice(0, 3).join(', '));
        }

        const unescapedAmps = htmlContent.match(/&(?!(?:amp|lt|gt|quot|#39|#x2F|#x60|#x3D|nbsp);)/g);
        if (unescapedAmps) {
          xhtmlIssues.push('Unescaped ampersands found: ' + unescapedAmps.slice(0, 3).join(', '));
        }

        const unquotedAttrs = htmlContent.match(/\s([a-z-]+)=([^"'\s>]+)(?=[\s>])/gi);
        if (unquotedAttrs) {
          xhtmlIssues.push('Unquoted attributes: ' + unquotedAttrs.slice(0, 3).join(', '));
        }

        if (xhtmlIssues.length > 0) {
          this.debug('XHTML Issues detected:');
          xhtmlIssues.forEach(issue => this.debug('  -', issue));
        }
      }

      const curlBase = this.settings.useCloudflared
        ? `${this.settings.cloudflaredPath || 'cloudflared'} access curl`
        : 'curl';

      const command = `${curlBase} "${this.settings.confluenceUrl}/rest/api/content" \
        -X POST \
        -H "Content-Type: application/json" \
        -H "Accept: application/json" \
        -d @"${tempJsonPath}"`;

      if (this.settings.debugMode) {
        this.debug('=== COMPLETE CURL REQUEST DEBUG ===');
        this.debug('Full command being executed:', command);
        this.debug('JSON payload being sent:');
        try {
          const jsonPayload = JSON.parse(jsonContent);
          this.debug(JSON.stringify(jsonPayload, null, 2));
        } catch (e) {
          this.debug('Raw JSON:', jsonContent);
        }
        this.debug('=== END CURL REQUEST DEBUG ===');
      }

      const { stdout, stderr } = await execAsync(command);

      await unlinkAsync(tempJsonPath).catch(() => {});

      console.log('Create command:', command);
      console.log('Create stdout:', stdout);
      if (stderr) console.log('Create stderr:', stderr);

      if (stdout.includes('<!DOCTYPE') || stdout.includes('<html')) {
        return {
          success: false,
          error: 'Authentication required. Run: cloudflared access login ' + this.settings.confluenceUrl
        };
      }

      let response;
      try {
        response = JSON.parse(stdout);
      } catch (parseError) {
        console.error('Failed to parse response:', stdout);
        return {
          success: false,
          error: 'Invalid response from Confluence. Enable debug mode for details.'
        };
      }

      console.log('Full Confluence response:', JSON.stringify(response, null, 2));

      if (response.statusCode && response.statusCode >= 400) {
        console.error('Confluence API error:', response);
        return {
          success: false,
          error: `Confluence error (${response.statusCode}): ${response.message || 'Unknown error'}`
        };
      }

      if (response.message && !response.id) {
        console.error('Confluence returned error message:', response.message);
        if (response.message.includes('space')) {
          return {
            success: false,
            error: `Space error: ${response.message}. Check your space key: "${this.settings.spaceKey}"`
          };
        }
        return {
          success: false,
          error: response.message
        };
      }

      if (response.id) {
        return {
          success: true,
          pageId: response.id
        };
      } else {
        console.error('Unexpected response structure:', response);
        return {
          success: false,
          error: 'No page ID in response. Check console for full response.'
        };
      }
    } catch (error: any) {
      console.error('Create page error:', error);
      const errorMsg = error.message || error.toString();

      if (errorMsg.includes('command not found')) {
        return {
          success: false,
          error: 'cloudflared not found. Install it and ensure it\'s in your PATH.'
        };
      } else if (errorMsg.includes('spawn')) {
        return {
          success: false,
          error: 'Failed to execute cloudflared. Check that it\'s installed correctly.'
        };
      } else if (error.code === 'ENOENT') {
        return {
          success: false,
          error: 'cloudflared command not found in system PATH.'
        };
      }

      return {
        success: false,
        error: errorMsg
      };
    }
  }

  private async updatePage(pageId: string, title: string, htmlContent: string): Promise<PublishResult> {
    const versionCommand = this.buildCurlCommand(
      `${this.settings.confluenceUrl}/rest/api/content/${pageId}?expand=version`,
      'GET',
      null
    );

    try {
      const { stdout: versionStdout } = await execAsync(versionCommand);
      const currentPage = JSON.parse(versionStdout);
      const currentVersion = currentPage.version.number;

      const updatePayload = {
        id: pageId,
        type: 'page',
        title: title,
        space: {
          key: this.settings.spaceKey
        },
        body: {
          storage: {
            value: htmlContent,
            representation: 'storage'
          }
        },
        version: {
          number: currentVersion + 1
        }
      };

      console.log('Updating page:', pageId);
      console.log('HTML content length:', htmlContent.length);

      if (this.settings.debugMode) {
        this.debug('=== HTML BEING SENT TO CONFLUENCE ===');
        this.debug('First 2000 chars:', htmlContent.substring(0, 2000));

        const lines = htmlContent.split('\n');
        this.debug('Total lines:', lines.length);
        for (let i = 0; i < Math.min(10, lines.length); i++) {
          this.debug(`Line ${i + 1}: ${lines[i]}`);
          if (i === 5) {
            this.debug(`  Character at [6,7]: '${lines[i].charAt(6)}' (code: ${lines[i].charCodeAt(6)})`);
            this.debug(`  Context: "${lines[i].substring(0, 20)}..."`);
          }
        }
        this.debug('=== END HTML DEBUG ===');
      }

      const timestamp = new Date().getTime();
      const tempJsonPath = `/tmp/confluence-update-${timestamp}.json`;
      const jsonContent = JSON.stringify(updatePayload);

      await writeFileAsync(tempJsonPath, jsonContent, 'utf-8');

      if (this.settings.debugMode) {
        const debugPath = tempJsonPath.replace('.json', '.html');
        await writeFileAsync(debugPath, htmlContent, 'utf-8');
        this.debug('Update HTML content saved to:', debugPath);
        this.debug('First 500 chars of HTML:', htmlContent.substring(0, 500));

        const duplicateStyleRegex = /<[^>]+style="[^"]*"[^>]+style="[^"]*"[^>]*>/gi;
        const duplicates = htmlContent.match(duplicateStyleRegex);
        if (duplicates) {
          console.error('FOUND DUPLICATE STYLE ATTRIBUTES:');
          duplicates.forEach((dup, i) => {
            console.error(`  ${i + 1}: ${dup.substring(0, 200)}`);
          });
        }

        const lines = htmlContent.split('\n');
        if (lines.length >= 64) {
          this.debug('Line 64 content:', lines[63]);
          if (lines[63].length >= 358) {
            this.debug('Character around position 358:', lines[63].substring(350, 370));
          }
        }
      }

      const curlBase = this.settings.useCloudflared
        ? `${this.settings.cloudflaredPath || 'cloudflared'} access curl`
        : 'curl';

      const updateCommand = this.settings.useCloudflared
        ? `${curlBase} "${this.settings.confluenceUrl}/rest/api/content/${pageId}" -X PUT -H "Content-Type: application/json" -H "Accept: application/json" -d @"${tempJsonPath}"`
        : `${curlBase} -X PUT "${this.settings.confluenceUrl}/rest/api/content/${pageId}" -H "Content-Type: application/json" -H "Accept: application/json" -d @"${tempJsonPath}"`;

      if (this.settings.debugMode) {
        this.debug('=== COMPLETE UPDATE CURL REQUEST DEBUG ===');
        this.debug('Full update command being executed:', updateCommand);
        this.debug('JSON payload being sent:');
        try {
          const jsonPayload = JSON.parse(jsonContent);
          this.debug(JSON.stringify(jsonPayload, null, 2));
        } catch (e) {
          this.debug('Raw JSON:', jsonContent);
        }
        this.debug('=== END UPDATE CURL REQUEST DEBUG ===');
      }

      console.log('Update command:', updateCommand);
      const { stdout, stderr } = await execAsync(updateCommand);

      await unlinkAsync(tempJsonPath).catch(() => {});

      console.log('Update stdout:', stdout);
      if (stderr) console.log('Update stderr:', stderr);

      if (stdout.includes('<!DOCTYPE') || stdout.includes('<html')) {
        return {
          success: false,
          error: 'Authentication required for update. Run: cloudflared access login ' + this.settings.confluenceUrl
        };
      }

      let response;
      try {
        response = JSON.parse(stdout);
      } catch (parseError) {
        console.error('Failed to parse update response:', stdout);
        return {
          success: false,
          error: 'Invalid response from Confluence during update. Check console for details.'
        };
      }

      if (response.statusCode && response.statusCode >= 400) {
        console.error('Confluence update API error:', response);
        return {
          success: false,
          error: `Update failed (${response.statusCode}): ${response.message || 'Unknown error'}`
        };
      }

      if (response.id) {
        return {
          success: true,
          pageId: response.id
        };
      } else {
        console.error('Unexpected update response:', response);
        return {
          success: false,
          error: 'Failed to update page - no ID in response'
        };
      }
    } catch (error: any) {
      console.error('Update page error:', error);
      const errorMsg = error.message || error.toString();

      if (errorMsg.includes('parse "-X"')) {
        return {
          success: false,
          error: 'Command syntax error. Check cloudflared configuration.'
        };
      }

      return {
        success: false,
        error: `Update failed: ${errorMsg}`
      };
    }
  }

  async uploadAndReplaceImages(markdown: string, file: TFile, pageId: string): Promise<string> {
    if (!this.app) return markdown;

    let processedMarkdown = markdown;

    const imageRegex = /!\[([^\]]*)\]\(([^)]+)\)|!\[\[([^\]]+)\]\]/g;
    const matches = Array.from(markdown.matchAll(imageRegex));

    console.log(`Found ${matches.length} image references to process`);

    interface UploadTask {
      fullMatch: string;
      imagePath: string;
      altText: string;
      imageFile: TFile;
    }

    const uploadTasks: UploadTask[] = [];

    for (const match of matches) {
      const fullMatch = match[0];
      let imagePath: string;
      let altText: string;

      if (match[3]) {
        const parts = match[3].split('|');
        imagePath = parts[0].trim();
        altText = parts[1]?.trim() || imagePath;
        console.log(`Processing Obsidian embed: ${imagePath}`);
      } else {
        altText = match[1] || '';
        imagePath = match[2];
        console.log(`Processing markdown image: ${imagePath}`);
      }

      if (imagePath.startsWith('http://') || imagePath.startsWith('https://')) {
        console.log(`Skipping external image: ${imagePath}`);
        continue;
      }

      const imageFile = this.app.metadataCache.getFirstLinkpathDest(imagePath, file.path);

      if (imageFile && imageFile instanceof TFile) {
        console.log(`Found image file: ${imageFile.path}`);
        uploadTasks.push({ fullMatch, imagePath, altText, imageFile });
      } else {
        console.warn(`Could not find image file for path: ${imagePath}`);
      }
    }

    if (uploadTasks.length === 0) {
      return processedMarkdown;
    }

    console.log(`Starting parallel upload of ${uploadTasks.length} images...`);
    const startTime = Date.now();

    let concurrency = this.settings.uploadConcurrency || 10;

    if (concurrency < 1) {
      console.warn(`Invalid concurrency setting: ${concurrency}, using default of 3`);
      concurrency = 3;
    } else if (concurrency > 20) {
      console.warn(`High concurrency setting: ${concurrency}, consider using a lower value to avoid server overload`);
    }

    const results = new Map<string, string>();
    let completedCount = 0;

    console.log(`Using concurrency limit of ${concurrency} parallel uploads`);
    console.log(`Image files to upload: ${uploadTasks.map(t => t.imageFile.name).join(', ')}`);

    const uploadWithRetry = async (task: UploadTask): Promise<void> => {
      const maxRetries = this.settings.uploadRetries || 2;
      let lastError: any;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          if (attempt > 0) {
            console.log(`Retry ${attempt}/${maxRetries} for ${task.imageFile.name}`);
          }

          console.log(`Uploading ${task.imageFile.name} to Confluence page ${pageId}...`);
          const attachmentUrl = await this.uploadAttachment(pageId, task.imageFile);

          if (attachmentUrl) {
            completedCount++;
            console.log(`✅ Successfully uploaded image ${completedCount}/${uploadTasks.length}: ${task.imageFile.name}. URL: ${attachmentUrl}`);
            results.set(task.fullMatch, `![${task.altText}](${attachmentUrl})`);
            return;
          } else {
            throw new Error(`Failed to get attachment URL for ${task.imagePath}`);
          }
        } catch (error) {
          lastError = error;
          console.error(`Attempt ${attempt + 1} failed for ${task.imagePath}:`, error);

          if (attempt < maxRetries) {
            const delay = Math.min(1000 * Math.pow(2, attempt), 5000);
            await new Promise(resolve => setTimeout(resolve, delay));
          }
        }
      }

      console.error(`All attempts failed for ${task.imagePath}:`, lastError);
    };

    const runWithConcurrency = async (tasks: UploadTask[], limit: number) => {
      let index = 0;
      const promises: Promise<void>[] = [];

      const worker = async (): Promise<void> => {
        while (index < tasks.length) {
          const currentIndex = index++;
          const task = tasks[currentIndex];

          try {
            console.log(`Starting upload ${currentIndex + 1}/${tasks.length}: ${task.imageFile.name}`);
            await uploadWithRetry(task);
            console.log(`Completed upload ${currentIndex + 1}/${tasks.length}: ${task.imageFile.name}`);
          } catch (error) {
            console.error(`Failed upload ${currentIndex + 1}/${tasks.length}: ${task.imageFile.name}`, error);
          }
        }
      };

      const workerCount = Math.min(limit, tasks.length);
      console.log(`Starting ${workerCount} parallel workers for ${tasks.length} uploads`);

      for (let i = 0; i < workerCount; i++) {
        promises.push(worker());
      }

      await Promise.all(promises);
    };

    await runWithConcurrency(uploadTasks, concurrency);

    const elapsedTime = ((Date.now() - startTime) / 1000).toFixed(2);
    const successRate = ((results.size / uploadTasks.length) * 100).toFixed(1);
    console.log(`🎉 Parallel upload completed: ${results.size}/${uploadTasks.length} images (${successRate}%) in ${elapsedTime}s`);

    if (results.size < uploadTasks.length) {
      const failedCount = uploadTasks.length - results.size;
      console.warn(`⚠️ ${failedCount} image upload(s) failed. Check console for details.`);
    }

    for (const [original, replacement] of results.entries()) {
      processedMarkdown = processedMarkdown.replace(original, replacement);
    }

    return processedMarkdown;
  }

  async uploadAttachment(pageId: string, file: TFile): Promise<string | null> {
    if (!this.app) return null;

    try {
      const uploadStartTime = Date.now();
      console.log(`📤 Starting upload for attachment: ${file.name}`);

      const arrayBuffer = await this.app.vault.readBinary(file);
      console.log(`Read file: ${file.name}, size: ${arrayBuffer.byteLength} bytes`);

      const timestamp = new Date().getTime();
      const safeFileName = file.name.replace(/[^a-zA-Z0-9.-]/g, '_');
      const tempPath = `/tmp/confluence-upload-${timestamp}-${safeFileName}`;

      await writeFileAsync(tempPath, Buffer.from(arrayBuffer));
      console.log(`Wrote temp file: ${tempPath}`);

      const checkUrl = `${this.settings.confluenceUrl}/rest/api/content/${pageId}/child/attachment?filename=${encodeURIComponent(file.name)}`;

      const curlCommand = this.settings.useCloudflared
        ? `${this.settings.cloudflaredPath || 'cloudflared'} access curl`
        : 'curl';

      const checkCommand = this.settings.useCloudflared
        ? `${curlCommand} "${checkUrl}" -X GET -H "Accept: application/json"`
        : `${curlCommand} -X GET "${checkUrl}" -H "Accept: application/json"`;

      let attachmentId: string | null = null;
      try {
        const { stdout: checkStdout } = await execAsync(checkCommand);
        const checkResponse = JSON.parse(checkStdout);
        if (checkResponse.results && checkResponse.results.length > 0) {
          attachmentId = checkResponse.results[0].id;
          console.log(`Found existing attachment with ID: ${attachmentId}`);
        }
      } catch (e) {
        console.log('No existing attachment found, will create new');
      }

      let uploadCommand: string;
      let uploadUrl: string;

      if (attachmentId) {
        uploadUrl = `${this.settings.confluenceUrl}/rest/api/content/${pageId}/child/attachment/${attachmentId}/data`;
        uploadCommand = this.settings.useCloudflared
          ? `${curlCommand} "${uploadUrl}" -X POST -H "X-Atlassian-Token: nocheck" -F "file=@${tempPath}" -F "minorEdit=true" -F "comment=Updated from Obsidian"`
          : `${curlCommand} -X POST "${uploadUrl}" -H "X-Atlassian-Token: nocheck" -F "file=@${tempPath}" -F "minorEdit=true" -F "comment=Updated from Obsidian"`;
      } else {
        uploadUrl = `${this.settings.confluenceUrl}/rest/api/content/${pageId}/child/attachment`;
        uploadCommand = this.settings.useCloudflared
          ? `${curlCommand} "${uploadUrl}" -X POST -H "X-Atlassian-Token: nocheck" -F "file=@${tempPath}" -F "minorEdit=true" -F "comment=Uploaded from Obsidian"`
          : `${curlCommand} -X POST "${uploadUrl}" -H "X-Atlassian-Token: nocheck" -F "file=@${tempPath}" -F "minorEdit=true" -F "comment=Uploaded from Obsidian"`;
      }

      console.log(`Uploading to: ${uploadUrl}`);
      const { stdout, stderr } = await execAsync(uploadCommand);

      console.log('Upload response:', stdout);
      if (stderr) console.log('Upload stderr:', stderr);

      await unlinkAsync(tempPath).catch(() => {});

      try {
        const response = JSON.parse(stdout);
        if (response.results && response.results.length > 0) {
          const attachment = response.results[0];
          const downloadUrl = `${this.settings.confluenceUrl}${attachment._links.download}`;
          const uploadTime = ((Date.now() - uploadStartTime) / 1000).toFixed(2);
          console.log(`✅ Upload completed in ${uploadTime}s. URL: ${downloadUrl}`);
          return downloadUrl;
        } else if (response.id && response._links) {
          const downloadUrl = `${this.settings.confluenceUrl}${response._links.download}`;
          const uploadTime = ((Date.now() - uploadStartTime) / 1000).toFixed(2);
          console.log(`✅ Upload completed in ${uploadTime}s. URL: ${downloadUrl}`);
          return downloadUrl;
        }
      } catch (e) {
        console.error('Failed to parse upload response:', e);
        console.error('Response was:', stdout);
      }

      return null;
    } catch (error: any) {
      console.error('Error uploading attachment:', error);
      console.error('Error details:', error.message);
      return null;
    }
  }

  private buildCurlCommand(url: string, method: string, data: string | null): string {
    const headers = [
      '-H "Content-Type: application/json"',
      '-H "Accept: application/json"'
    ];

    let command: string;
    if (this.settings.useCloudflared) {
      const cloudflaredCmd = this.settings.cloudflaredPath || 'cloudflared';
      const quotedCmd = cloudflaredCmd.includes(' ') ? `"${cloudflaredCmd}"` : cloudflaredCmd;
      command = `${quotedCmd} access curl "${url}" -X ${method} ${headers.join(' ')}`;
    } else {
      throw new Error('Non-cloudflared authentication not yet implemented');
    }

    if (data) {
      const escapedData = data.replace(/'/g, "'\"'\"'");
      command += ` -d '${escapedData}'`;
    }

    this.debug('=== CURL COMMAND DEBUG ===');
    this.debug('Built curl command:', command);
    if (data) {
      this.debug('Request payload:', data);
    }
    this.debug('=== END CURL COMMAND DEBUG ===');

    return command;
  }
}

class ConfluencePublishSettingTab extends PluginSettingTab {
  plugin: ConfluencePublishPlugin;

  constructor(app: App, plugin: ConfluencePublishPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Confluence Publisher Settings' });
    containerEl.createEl('h3', { text: 'Connection Settings' });

    new Setting(containerEl)
      .setName('Confluence URL')
      .setDesc('Your Confluence instance URL (e.g., https://wiki.your-corporate-domain.org)')
      .addText(text => text
        .setPlaceholder('https://wiki.your-corporate-domain.org')
        .setValue(this.plugin.settings.confluenceUrl)
        .onChange(async (value) => {
          this.plugin.settings.confluenceUrl = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Space Key')
      .setDesc('Your Confluence space key (e.g., ~username for personal space)')
      .addText(text => text
        .setPlaceholder('~schachte')
        .setValue(this.plugin.settings.spaceKey)
        .onChange(async (value) => {
          this.plugin.settings.spaceKey = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Parent Page ID')
      .setDesc('Optional: Parent page ID to create pages under (leave empty for root)')
      .addText(text => text
        .setPlaceholder('12345678')
        .setValue(this.plugin.settings.parentPageId)
        .onChange(async (value) => {
          this.plugin.settings.parentPageId = value;
          await this.plugin.saveSettings();
        }));

    containerEl.createEl('h3', { text: 'Authentication' });

    new Setting(containerEl)
      .setName('Use Cloudflared')
      .setDesc('Use cloudflared access for authentication')
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.useCloudflared)
        .onChange(async (value) => {
          this.plugin.settings.useCloudflared = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Cloudflared Path')
      .setDesc('Path to cloudflared binary (e.g., /opt/homebrew/bin/cloudflared). Leave as "cloudflared" to use system PATH')
      .addText(text => text
        .setPlaceholder('cloudflared')
        .setValue(this.plugin.settings.cloudflaredPath)
        .onChange(async (value) => {
          this.plugin.settings.cloudflaredPath = value || 'cloudflared';
          await this.plugin.saveSettings();
        }))
      .addButton(button => button
        .setButtonText('Auto-detect')
        .onClick(async () => {
          const detected = await this.plugin.detectCloudflaredPath();
          if (detected) {
            this.plugin.settings.cloudflaredPath = detected;
            await this.plugin.saveSettings();
            this.display();
          }
        }));

    containerEl.createEl('h3', { text: 'Publishing Options' });

    new Setting(containerEl)
      .setName('Update Existing Pages')
      .setDesc('If a page with the same title exists, update it instead of creating a new one')
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.updateExisting)
        .onChange(async (value) => {
          this.plugin.settings.updateExisting = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Include Images')
      .setDesc('Upload and embed images from your notes to Confluence')
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.includeImages)
        .onChange(async (value) => {
          this.plugin.settings.includeImages = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Image Quality')
      .setDesc('JPEG compression quality for images (1-100)')
      .addSlider(slider => slider
        .setLimits(1, 100, 1)
        .setValue(this.plugin.settings.imageQuality)
        .setDynamicTooltip()
        .onChange(async (value) => {
          this.plugin.settings.imageQuality = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Maximum Image Width')
      .setDesc('Maximum width for images as percentage of page width (25-100%). Images are clickable to view full size.')
      .addSlider(slider => slider
        .setLimits(25, 100, 5)
        .setValue(this.plugin.settings.imageMaxWidth)
        .setDynamicTooltip()
        .onChange(async (value) => {
          this.plugin.settings.imageMaxWidth = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Upload Concurrency')
      .setDesc('Number of images to upload simultaneously (1-20). Default is 10. Higher values speed up uploads but may hit rate limits.')
      .addSlider(slider => slider
        .setLimits(1, 20, 1)
        .setValue(this.plugin.settings.uploadConcurrency)
        .setDynamicTooltip()
        .onChange(async (value) => {
          this.plugin.settings.uploadConcurrency = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Upload Retry Attempts')
      .setDesc('Number of retry attempts for failed image uploads (0-5)')
      .addSlider(slider => slider
        .setLimits(0, 5, 1)
        .setValue(this.plugin.settings.uploadRetries)
        .setDynamicTooltip()
        .onChange(async (value) => {
          this.plugin.settings.uploadRetries = value;
          await this.plugin.saveSettings();
        }));

    containerEl.createEl('h3', { text: 'Developer Options' });

    new Setting(containerEl)
      .setName('Debug Mode')
      .setDesc('Enable debug logging to console')
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.debugMode)
        .onChange(async (value) => {
          this.plugin.settings.debugMode = value;
          await this.plugin.saveSettings();
        }));

    containerEl.createEl('h3', { text: 'How to Use' });
    const instructionDiv = containerEl.createDiv('confluence-publish-instructions');
    instructionDiv.createEl('p', {
      text: 'Commands available in the command palette (Cmd/Ctrl + P):'
    });
    const ul = instructionDiv.createEl('ul');
    ul.createEl('li', { text: '"Publish to Confluence" - Publish immediately' });
    ul.createEl('li', { text: '"Publish with confirmation" - Shows confirmation dialog' });
    ul.createEl('li', { text: '"Publish folder" - Publish all notes in current folder' });
    instructionDiv.createEl('p', {
      text: 'You can also use the cloud icon in the left ribbon for quick access.'
    });

    containerEl.createEl('h3', { text: 'Tips' });
    const tipsDiv = containerEl.createDiv('confluence-publish-tips');
    tipsDiv.createEl('p', {
      text: '• Personal spaces typically use ~username format'
    });
    tipsDiv.createEl('p', {
      text: '• Check your Confluence space URL to find the exact space key'
    });
    tipsDiv.createEl('p', {
      text: '• Page IDs can be found in Confluence URLs after ?pageId='
    });
    tipsDiv.createEl('p', {
      text: '• Use cloudflared if your Confluence requires SSO authentication'
    });
  }
}

export default class ConfluencePublishPlugin extends Plugin {
  settings!: ConfluencePublishSettings;
  confluenceService!: ConfluenceService;

  async onload() {
    await this.loadSettings();

    if (this.settings.cloudflaredPath === 'cloudflared') {
      const detectedPath = await this.detectCloudflaredPath(false);
      if (detectedPath) {
        this.settings.cloudflaredPath = detectedPath;
        await this.saveSettings();
        new Notice(`Detected cloudflared at: ${detectedPath}`);
      }
    }

    this.confluenceService = new ConfluenceService(this.settings);
    this.confluenceService.setApp(this.app);

    this.addRibbonIcon('upload-cloud', 'Publish to Confluence', () => {
      this.publishCurrentNote();
    });

    this.addCommand({
      id: 'publish-to-confluence',
      name: 'Publish current note to Confluence',
      callback: () => {
        this.publishCurrentNote();
      }
    });

    this.addCommand({
      id: 'publish-to-confluence-with-confirm',
      name: 'Publish to Confluence (with confirmation)',
      callback: () => {
        this.publishCurrentNoteWithConfirmation();
      }
    });

    this.addCommand({
      id: 'publish-folder-to-confluence',
      name: 'Publish all notes in current folder to Confluence',
      callback: () => {
        this.publishCurrentFolder();
      }
    });

    this.addCommand({
      id: 'test-confluence-connection',
      name: 'Test Confluence connection',
      callback: () => {
        this.testConnection();
      }
    });

    this.addSettingTab(new ConfluencePublishSettingTab(this.app, this));
  }

  async publishCurrentNoteWithConfirmation() {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!activeView) {
      new Notice('No active note to publish');
      return;
    }

    const file = activeView.file;
    if (!file) {
      new Notice('No file in active view');
      return;
    }

    const modal = new Modal(this.app);
    modal.contentEl.addClass('confluence-publish-modal');
    modal.contentEl.createEl('h2', { text: 'Publish to Confluence?' });
    modal.contentEl.createEl('p', {
      text: `Are you sure you want to publish "${file.basename}" to Confluence?`
    });
    const buttonDiv = modal.contentEl.createDiv('modal-button-container');
    const confirmBtn = buttonDiv.createEl('button', { text: 'Publish', cls: 'mod-cta' });
    confirmBtn.addEventListener('click', () => {
      modal.close();
      this.publishCurrentNote();
    });
    const cancelBtn = buttonDiv.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => modal.close());
    modal.open();
  }

  async publishCurrentNote() {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!activeView) {
      new Notice('No active note to publish');
      return;
    }

    const file = activeView.file;
    if (!file) {
      new Notice('No file found');
      return;
    }

    const content = await this.app.vault.read(file);
    const title = file.basename;

    new Notice(`Publishing "${title}" to Confluence...`);

    try {
      const result = await this.confluenceService.publishNote(title, content, file);

      if (result.success) {
        new Notice(`✅ Successfully published to Confluence!`);
        if (result.pageUrl) {
          await navigator.clipboard.writeText(result.pageUrl);
          new Notice(`Page URL copied to clipboard!`);
        }
      } else {
        new Notice(`❌ Failed to publish: ${result.error}`);
      }
    } catch (error) {
      console.error('Publishing error:', error);
      new Notice(`❌ Error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async publishCurrentFolder() {
    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile) {
      new Notice('No active file to determine folder');
      return;
    }

    const folderPath = activeFile.parent?.path || '';
    const files = this.app.vault.getMarkdownFiles()
      .filter(f => f.parent?.path === folderPath);

    if (files.length === 0) {
      new Notice('No markdown files in current folder');
      return;
    }

    new Notice(`Publishing ${files.length} files to Confluence...`);

    let successCount = 0;
    let failCount = 0;

    for (const file of files) {
      try {
        const content = await this.app.vault.read(file);
        const result = await this.confluenceService.publishNote(
          file.basename,
          content,
          file
        );

        if (result.success) {
          successCount++;
        } else {
          failCount++;
          console.error(`Failed to publish ${file.basename}:`, result.error);
        }
      } catch (error) {
        failCount++;
        console.error(`Error publishing ${file.basename}:`, error);
      }
    }

    new Notice(`Batch publish complete: ${successCount} succeeded, ${failCount} failed`);
  }

  async testConnection() {
    new Notice('Testing Confluence connection...');

    try {
      const result = await this.confluenceService.testConnection();

      if (result.success) {
        new Notice(`✅ ${result.error}`);
      } else {
        new Notice(`❌ Connection failed: ${result.error}`);

        if (result.error?.includes('cloudflared command not found')) {
          new Notice('💡 Install cloudflared from: https://developers.cloudflare.com/cloudflare-one/');
        } else if (result.error?.includes('Authentication')) {
          new Notice(`💡 Run in terminal: cloudflared access login ${this.settings.confluenceUrl}`);
        }
      }
    } catch (error: any) {
      console.error('Connection test error:', error);
      new Notice(`❌ Test failed: ${error.message}`);
    }
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    if (this.confluenceService) {
      this.confluenceService.updateSettings(this.settings);
    }
  }

  onunload() {
    console.log('Confluence Publish plugin unloaded');
  }

  async detectCloudflaredPath(showNotices: boolean = true): Promise<string | null> {
    const commonPaths = [
      '/opt/homebrew/bin/cloudflared',
      '/usr/local/bin/cloudflared',
      '/usr/bin/cloudflared',
      '/home/linuxbrew/.linuxbrew/bin/cloudflared',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
      'C:\\ProgramData\\chocolatey\\bin\\cloudflared.exe',
    ];

    try {
      const { stdout } = await execAsync('which cloudflared');
      const path = stdout.trim();
      if (path) {
        if (showNotices) new Notice(`✅ Found cloudflared at: ${path}`);
        return path;
      }
    } catch {
    }

    for (const path of commonPaths) {
      try {
        const testCommand = process.platform === 'win32'
          ? `"${path}" version`
          : `test -x "${path}" && echo "exists"`;

        const { stdout } = await execAsync(testCommand);
        if (stdout) {
          if (showNotices) new Notice(`✅ Found cloudflared at: ${path}`);
          return path;
        }
      } catch {
      }
    }

    if (showNotices) new Notice('❌ Could not auto-detect cloudflared. Please enter the path manually.');
    return null;
  }
}
