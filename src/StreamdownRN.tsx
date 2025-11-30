/**
 * StreamdownRN - React Native Streaming Markdown Renderer
 *
 * A streaming-first markdown renderer with dynamic component injection,
 * inspired by Vercel's Streamdown but built specifically for React Native.
 */

import React, { useMemo, useCallback, useRef } from 'react';
import { View, Text } from 'react-native';

import { StreamdownRNProps, ThemeConfig, ComponentInstance, INITIAL_INCOMPLETE_STATE } from './core/types';
import { optimizeForStreaming, updateIncompleteTagState } from './core/parseIncomplete';
import { extractComponents, extractPartialComponents, injectComponentPlaceholders, getLastJSONCleanup } from './core/componentInjector';
import { darkTheme, darkMarkdownStyles } from './themes/dark';
import { lightTheme, lightMarkdownStyles } from './themes/light';
import { MarkdownRenderer } from './renderers/MarkdownRenderer';
import { CodeBlock } from './renderers/CodeBlock';
import { TableWrapper } from './renderers/TableWrapper';

/**
 * Get theme configuration with optional style overrides
 */
function getTheme(
  theme: StreamdownRNProps['theme'],
  styleOverrides?: Partial<Record<string, any>>
): {
  config: ThemeConfig;
  markdownStyles: any;
} {
  let baseConfig: ThemeConfig;
  let baseMarkdownStyles: any;

  if (typeof theme === 'object') {
    // Custom theme object - use light styles as base (more neutral)
    baseConfig = theme;
    baseMarkdownStyles = lightMarkdownStyles;
  } else if (theme === 'light') {
    baseConfig = lightTheme;
    baseMarkdownStyles = lightMarkdownStyles;
  } else {
    baseConfig = darkTheme;
    baseMarkdownStyles = darkMarkdownStyles;
  }

  // Deep merge style overrides
  const mergedStyles = styleOverrides
    ? { ...baseMarkdownStyles, ...styleOverrides }
    : baseMarkdownStyles;

  return {
    config: baseConfig,
    markdownStyles: mergedStyles,
  };
}

/**
 * StreamdownRN Component
 */
export const StreamdownRN: React.FC<StreamdownRNProps> = React.memo(({
  children,
  componentRegistry,
  theme = 'dark',
  styleOverrides,
  onComponentError,
  style,
  onStateUpdate,
  onComponentExtractionUpdate,
}) => {
  // Maintain incomplete tag state for performance optimization
  const incompleteTagStateRef = useRef(INITIAL_INCOMPLETE_STATE);

  // Process markdown with streaming optimizations
  const processedContent = useMemo(() => {
    if (!children || children.length === 0) {
      // Reset state when content is empty
      incompleteTagStateRef.current = INITIAL_INCOMPLETE_STATE;
      return { markdown: '', components: [] };
    }

    // Update incomplete tag state incrementally
    const newState = updateIncompleteTagState(incompleteTagStateRef.current, children);
    incompleteTagStateRef.current = newState;

    // Notify state update callback (for debugging)
    if (onStateUpdate) {
      onStateUpdate(newState);
    }

    // IMPORTANT: Extract partial components FIRST (before hiding incomplete syntax)
    const partialResult = extractPartialComponents(children, componentRegistry);

    // Fix incomplete markdown for streaming (pass state and registry for optimization)
    const optimizedMarkdown = optimizeForStreaming(partialResult.markdown, newState, componentRegistry);

    // Extract complete components
    const completeResult = extractComponents(optimizedMarkdown, componentRegistry, onComponentError);

    // Combine results: partials first (so they render before complete ones)
    const result = {
      markdown: completeResult.markdown,
      components: [...partialResult.components, ...completeResult.components],
    };

    // Notify component extraction update (for debugging)
    if (onComponentExtractionUpdate) {
      // Check for empty components in the markdown
      const emptyComponentMarkers = optimizedMarkdown.match(/__EMPTY_COMPONENT__([^_]+)__/g) || [];
      const emptyComponents = emptyComponentMarkers.map(marker => {
        const match = marker.match(/__EMPTY_COMPONENT__([^_]+)__/);
        return match ? match[1] : '';
      }).filter(Boolean);

      onComponentExtractionUpdate({
        emptyComponents,
        partialComponents: partialResult.components.map(c => ({
          name: c.name,
          fields: Object.keys(c.props).filter(k => k !== '_theme'),
        })),
        completeComponents: completeResult.components.map(c => ({
          name: c.name,
          fields: Object.keys(c.props).filter(k => k !== '_theme'),
        })),
        lastJSONCleanup: getLastJSONCleanup(),
      });
    }

    return result;
  }, [children, componentRegistry, onComponentError]);

  // Get theme configuration with style overrides
  const { config: themeConfig, markdownStyles } = useMemo(() => {
    return getTheme(theme, styleOverrides);
  }, [theme, styleOverrides]);

  // Render component instances
  const renderComponent = useCallback((componentInstance: ComponentInstance) => {
    const { component: Component, props, id, name } = componentInstance;

    try {
      // Render inline without extra wrapper View for truly inline components
      return <Component key={id} {...props} />;
    } catch (error) {
      // Handle component rendering errors gracefully
      const componentError = {
        componentName: name,
        error: error instanceof Error ? error : new Error(String(error)),
        props,
      };

      onComponentError?.(componentError);

      // Render error fallback inline
      return (
        <Text key={id} style={{ color: themeConfig.colors.link, fontSize: 14 }}>
          ⚠️ Error: {name}
        </Text>
      );
    }
  }, [onComponentError, themeConfig]);

  // Custom markdown rules for component injection and code blocks
  const customRules = useMemo(() => {
    const rules: any = {};

    // Create a map of components by ID for quick lookup
    const componentMap = new Map(
      processedContent.components.map(comp => [comp.id, comp])
    );

    // Custom inline code renderer to intercept component and skeleton markers
    // Always add this rule (even with 0 components) to handle skeleton markers
    rules.code_inline = (node: any, _children: any, _parent: any, styles: any) => {
        const codeContent = node.content || '';

        // Check if this is an empty component marker (component with no props yet)
        const emptyComponentMatch = codeContent.match(/__EMPTY_COMPONENT__([^_]+)__/);
        if (emptyComponentMatch && componentRegistry) {
          const componentName = emptyComponentMatch[1];
          const componentDef = componentRegistry.get(componentName);

          if (componentDef) {
            const Component = componentDef.component;
            const propsWithTheme = { _theme: themeConfig };
            return <Component key={node.key} {...propsWithTheme} />;
          }
        }

        // Check if this is a partial component marker
        const partialMatch = codeContent.match(/__PARTIAL_COMPONENT__([^_]+)__([^_]+)__/);
        if (partialMatch) {
          const componentId = partialMatch[1];

          const componentInstance = componentMap.get(componentId);

          if (componentInstance) {
            // Pass theme to component via props
            const propsWithTheme = { ...componentInstance.props, _theme: themeConfig };
            const Component = componentInstance.component;
            return <Component key={componentId} {...propsWithTheme} />;
          }
        }

        // Check if this is a complete component marker
        const markerMatch = codeContent.match(/__COMPONENT__([^_]+)__([^_]+)__/);

        if (markerMatch) {
          const componentId = markerMatch[1];

          const componentInstance = componentMap.get(componentId);

          if (componentInstance) {
            // Pass theme to component via props
            const propsWithTheme = { ...componentInstance.props, _theme: themeConfig };
            const Component = componentInstance.component;
            return <Component key={componentId} {...propsWithTheme} />;
          }
        }

        // Not a component or skeleton marker, render as regular inline code
        return <Text key={node.key} style={styles.code_inline}>{codeContent}</Text>;
      };

    if (processedContent.components.length > 0) {
      // Custom paragraph renderer that keeps components inline
      rules.paragraph = (node: any, children: any, _parent: any, styles: any) => {
        // Check if this paragraph contains component markers
        // NOTE: Backticks are stripped by markdown parser, match raw markers
        const textContent = node.content || '';
        const hasComponentMarker = /__COMPONENT__/.test(textContent);

        if (!hasComponentMarker) {
          // Regular paragraph without components
          return <Text key={node.key} style={styles.paragraph}>{children}</Text>;
        }

        // Parse paragraph and render text + components inline
        const segments: any[] = [];
        // Match WITHOUT backticks: __COMPONENT__ID__NAME__
        const markerPattern = /__COMPONENT__([^_]+)__([^_]+)__/g;
        let lastIndex = 0;
        let match;

        while ((match = markerPattern.exec(textContent)) !== null) {
          const componentId = match[1];

          // Add text before component
          if (match.index > lastIndex) {
            segments.push({
              type: 'text',
              content: textContent.substring(lastIndex, match.index)
            });
          }

          // Add component
          const componentInstance = componentMap.get(componentId);
          if (componentInstance) {
            segments.push({
              type: 'component',
              content: componentInstance
            });
          }

          lastIndex = match.index + match[0].length;
        }

        // Add remaining text
        if (lastIndex < textContent.length) {
          segments.push({
            type: 'text',
            content: textContent.substring(lastIndex)
          });
        }

        // Render all segments in a single Text component for true inline flow
        return (
          <Text key={node.key} style={styles.paragraph}>
            {segments.map((segment, idx) => {
              if (segment.type === 'text') {
                return <Text key={`text-${idx}`}>{segment.content}</Text>;
              } else {
                return renderComponent(segment.content);
              }
            })}
          </Text>
        );
      };
    }

    // Custom code block renderer
    rules.fence = (node: any, _children: any, _parent: any, _styles: any) => {
      const language = node.sourceInfo || '';
      const code = node.content || '';

      return (
        <CodeBlock
          key={node.key}
          code={code}
          language={language}
          theme={themeConfig}
        />
      );
    };

    // Custom table renderer with horizontal scroll
    rules.table = (node: any, children: any, _parent: any, styles: any) => {
      const TableComponent = (
        <View key={node.key} style={styles.table}>
          {children}
        </View>
      );

      return <TableWrapper key={`wrapper-${node.key}`}>{TableComponent}</TableWrapper>;
    };

    return rules;
  }, [processedContent.components, renderComponent, themeConfig]);

  // Prepare markdown with component placeholders
  const markdownWithPlaceholders = useMemo(() => {
    return injectComponentPlaceholders(processedContent.markdown, processedContent.components);
  }, [processedContent]);

  // Handle empty content
  if (!children || children.trim().length === 0) {
    return null;
  }

  return (
    <View style={[{ flex: 1 }, style]}>
      <MarkdownRenderer
        style={markdownStyles}
        rules={customRules}
        theme={typeof theme === 'string' ? theme : 'dark'}
      >
        {markdownWithPlaceholders}
      </MarkdownRenderer>
    </View>
  );
}, (prevProps, nextProps) => {
  // Only re-render if children, theme, or styleOverrides change
  return prevProps.children === nextProps.children &&
         prevProps.theme === nextProps.theme &&
         prevProps.styleOverrides === nextProps.styleOverrides;
});

export default StreamdownRN;
