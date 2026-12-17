/* c8 ignore start */

import { logger, FunctionalCallback } from '@twilio/flex-dev-utils';
import { FlexPluginError } from '@twilio/flex-dev-utils/dist/errors';
import { AsyncSeriesHook, SyncHook } from 'tapable';
import ForkTsCheckerWebpackPlugin from 'fork-ts-checker-webpack-plugin';
import type { Issue } from 'fork-ts-checker-webpack-plugin/lib/issue/issue';
import webpack, { Compiler as WebpackCompiler, Configuration, StatsError, WebpackError, Stats } from 'webpack5';
import { getCliPaths, getPaths, readRunPluginsJson, writeJSONFile } from '@twilio/flex-dev-utils/dist/fs';
import { getLocalAndNetworkUrls } from '@twilio/flex-dev-utils/dist/urls';

import { OnCompileCompletePayload } from './devServer/ipcServer';
import { OnRemotePlugins, Plugin } from './devServer/pluginServer';
import { devServerSuccessful } from './prints';
import { CompilerMessage, formatMessages } from './formatMessages';
import ToJsonOutput = webpack.StatsCompilation;

interface ErrorsAndWarnings {
  errors: StatsError[] | WebpackError[] | string[];
  warnings: StatsError[] | WebpackError[] | string[];
}

type OnCompile = (payload: OnCompileCompletePayload) => void;
interface OnCompileResult {
  [key: string]: ToJsonOutput;
}
interface CompilerHooks {
  beforeCompile: AsyncSeriesHook<[any]>;
  done: AsyncSeriesHook<Stats>;
  invalid: SyncHook<[null | string, number]>;
}
interface Hook extends CompilerHooks {
  tsCompiled: SyncHook<string[], string[]>;
}
// @ts-ignore
export interface Compiler extends WebpackCompiler {
  hooks: Hook;
}
interface CompilerRenderer {
  onCompile: OnCompile;
  onRemotePlugins: OnRemotePlugins;
}

// Holds all compilation errors
const results: OnCompileResult = {};

/**
 * Creates a webpack compiler
 *
 * @param config      the Webpack configuration
 * @param devServer   whether to run the devserver or not
 * @param type        the webpack compile type
 * @param localPlugins  the names of plugins to run locally
 */
/* c8 ignore next */
export default (
  config: Configuration,
  devServer: boolean,
  isJavaScriptServer: boolean,
  onCompile: OnCompile,
): Compiler => {
  logger.debug('Creating webpack compiler');

  try {
    const compiler: Compiler = webpack(config) as unknown as Compiler;
    if (!Object.isExtensible(compiler.hooks)) {
      compiler.hooks = { ...compiler.hooks };
    }
    compiler.hooks.tsCompiled = new SyncHook(['warnings', 'errors']);

    // For build, we don't need to tap into any hooks
    if (!devServer) {
      return compiler;
    }
    let tsMessagesPromise: Promise<ErrorsAndWarnings>;
    let tsMessagesResolver: FunctionalCallback<ErrorsAndWarnings, void>;

    if (getPaths().app.isTSProject()) {
      compiler.hooks.beforeCompile.tap('beforeCompile', () => {
        tsMessagesPromise = new Promise((resolve) => {
          tsMessagesResolver = (msgs: ErrorsAndWarnings) => resolve(msgs);
        });
      });

      /*
       * fork-ts-checker-webpack-plugin resolves its own nested copy of the `webpack` peer dependency,
       * which TypeScript sees as a distinct (though compatible) Compiler type from our own webpack5 import.
       */
      ForkTsCheckerWebpackPlugin.getCompilerHooks(
        compiler as unknown as Parameters<typeof ForkTsCheckerWebpackPlugin.getCompilerHooks>[0],
      ).issues.tap('afterTSCheck', (issues: Issue[]) => {
        const format = (issue: Issue) => {
          const location = issue.location ? `:${issue.location.start.line}:${issue.location.start.column}` : '';

          return `${issue.file ?? ''}${location}\n${issue.code}: ${issue.message}`;
        };

        if (tsMessagesResolver) {
          tsMessagesResolver({
            errors: issues.filter((issue) => issue.severity === 'error').map(format),
            warnings: issues.filter((issue) => issue.severity === 'warning').map(format),
          });
        }

        // issues is a SyncWaterfallHook - must return the (possibly filtered) issues to pass along
        return issues;
      });
    }

    // invalid is `bundle invalidated` and is invoked when files are modified in dev-server.
    compiler.hooks.invalid.tap('invalid', () => {
      logger.clearTerminal();
      logger.info(`Re-compiling **${getPaths().app.name}**`);
    });

    compiler.hooks.done.tap('done', async (stats) => {
      const result = stats?.toJson({ all: false, errors: true, warnings: true });
      if (getPaths().app.isTSProject() && !stats.hasErrors()) {
        const delayedMsg = setTimeout(() => {
          logger.notice('Waiting for Typescript check results...');
        }, 100);
        const messages = await tsMessagesPromise;
        clearTimeout(delayedMsg);

        // Push ts-compile errors into compiler
        result?.errors?.push(...(messages.errors as StatsError[]));
        stats.compilation.errors.push(...(messages.errors as WebpackError[]));
        result?.warnings?.push(...(messages.warnings as StatsError[]));
        stats.compilation.warnings.push(...(messages.warnings as WebpackError[]));

        compiler.hooks.tsCompiled.call(messages.warnings as string[], messages.errors as string[]);
      }

      /*
       * Every plugin process read-modify-writes the same runPlugins.json when it finishes compiling. The random
       * delay (same as the webpack 4 compiler) staggers them so the last writer does not drop another's entry.
       */
      setTimeout(() => {
        const config = readRunPluginsJson();

        // Add the plugin to the loaded plugins configuration file
        if (isJavaScriptServer) {
          config.loadedPlugins.push(getPaths().app.name);
          writeJSONFile(config, getCliPaths().localPluginsJsonPath);
        }

        // Check to see if the plugin is the last bundle to be loaded
        onCompile({
          result,
          appName: getPaths().app.name,
          lastPluginBundle: config.plugins.length === config.loadedPlugins.length,
        });
      }, Math.round(Math.random() * 1000));
    });

    return compiler;
  } catch (err) {
    // @ts-ignore
    throw new FlexPluginError(`Failed to create a webpack compiler: ${err.message}`);
  }
};

/**
 * Prints the errors and warnings or a successful message when compilation finishes
 * @param port    the port the server is running on
 * @param localPlugins the local plugins running
 * @param showSuccessMsg    whether to show succecss message or not
 * @param hasRemote         whether there are any remote plugins
 */
export const compilerRenderer = (
  port: number,
  localPlugins: string[],
  showSuccessMsg: boolean,
  hasRemote: boolean,
): CompilerRenderer => {
  const { local, network } = getLocalAndNetworkUrls(port);
  const remotePlugins: Plugin[] = [];
  const serverSuccessful = (list: Plugin[]) => {
    list.forEach((l) => {
      if (!remotePlugins.some((r) => r.name === l.name)) {
        remotePlugins.push(l);
      }
    });

    logger.clearTerminal();
    devServerSuccessful(local, network, localPlugins, remotePlugins, hasRemote);
  };

  return {
    onRemotePlugins: serverSuccessful,
    onCompile: ({ result, appName }) => {
      logger.clearTerminal();
      results[appName] = result;

      const isSuccessful = Object.values(results).every(
        (r) => r.errors && r.errors.length === 0 && r.warnings && r.warnings.length === 0,
      );
      if (isSuccessful) {
        if (showSuccessMsg) {
          serverSuccessful([]);
        }
        return;
      }

      Object.keys(results).forEach((name) => {
        const formatted = formatMessages(
          results[name].errors as CompilerMessage[],
          results[name].warnings as CompilerMessage[],
        );

        // Only show errors if both exist
        if (formatted.errors.length) {
          /*
           * Most errors are duplicate of the same error
           * So only show the first error
           */
          formatted.errors.length = 1;

          logger.error(`Failed to compile plugin ${logger.colors.red.bold(name)}.`);
          logger.info(formatted.errors.join('\n'));
          logger.newline();
          return;
        }

        if (formatted.warnings.length) {
          logger.warning(`Compiled plugin ${logger.colors.yellow.bold(name)} with warning(s).`);
          logger.info(formatted.warnings.join('\n'));
          logger.newline();
        }
      });
    },
  };
};
/* c8 ignore stop */
