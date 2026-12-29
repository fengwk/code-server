import { logger } from "@coder/logger"
import cookieParser from "cookie-parser"
import * as express from "express"
import { promises as fs } from "fs"
import * as path from "path"
import * as tls from "tls"
import { Disposable } from "../../common/emitter"
import { getCookieSessionName, HttpCode, HttpError } from "../../common/http"
import { plural } from "../../common/util"
import { App } from "../app"
import { bundledIconPaths } from "../appIcon"
import { AuthType, DefaultedArgs } from "../cli"
import { rootPath } from "../constants"
import { Heart } from "../heart"
import { redirect } from "../http"
import { ManagedViewManager, MANAGED_VIEW_PATH } from "../managedViews"
import { CoderSettings, SettingsProvider } from "../settings"
import { UpdateProvider } from "../update"
import { getMediaMime, paths } from "../util"
import type { WebsocketRequest } from "../wsRouter"
import * as domainProxy from "./domainProxy"
import { errorHandler, wsErrorHandler } from "./errors"
import * as health from "./health"
import * as login from "./login"
import * as logout from "./logout"
import * as managedViews from "./managedViews"
import * as pathProxy from "./pathProxy"
import { createStaticHandler } from "./static"
import * as update from "./update"
import * as vscode from "./vscode"

/**
 * Register all routes and middleware.
 */
export const register = async (
  app: App,
  args: DefaultedArgs,
): Promise<{ disposeRoutes: Disposable["dispose"]; heart: Heart }> => {
  const heart = new Heart(path.join(paths.data, "heartbeat"), async () => {
    return new Promise((resolve, reject) => {
      // getConnections appears to not call the callback when there are no more
      // connections.  Feels like it must be a bug?  For now add a timer to make
      // sure we eventually resolve.
      const timer = setTimeout(() => {
        logger.debug("Node failed to respond with connections; assuming zero")
        resolve(false)
      }, 5000)
      app.server.getConnections((error, count) => {
        clearTimeout(timer)
        if (error) {
          return reject(error)
        }
        logger.debug(plural(count, `${count} active connection`))
        resolve(count > 0)
      })
    })
  })

  app.router.disable("x-powered-by")
  app.wsRouter.disable("x-powered-by")

  app.router.use(cookieParser())
  app.wsRouter.use(cookieParser())

  const settings = new SettingsProvider<CoderSettings>(path.join(args["user-data-dir"], "coder.json"))
  const updater = new UpdateProvider("https://api.github.com/repos/coder/code-server/releases/latest", settings)
  const managedViewManager = new ManagedViewManager()
  const managedViewRouters = managedViews.createViewRouters(managedViewManager)
  const managementRouter = managedViews.createManagementRouter(managedViewManager)

  const cookieSessionName = getCookieSessionName(args["cookie-suffix"])

  const common: express.RequestHandler = (req, _, next) => {
    // /healthz|/healthz/ needs to be excluded otherwise health checks will make
    // it look like code-server is always in use.
    if (!/^\/healthz\/?$/.test(req.path)) {
      // NOTE@jsjoeio - intentionally not awaiting the .beat() call here because
      // we don't want to slow down the request.
      heart.beat()
    }

    // Add common variables routes can use.
    req.args = args
    req.heart = heart
    req.settings = settings
    req.updater = updater
    req.cookieSessionName = cookieSessionName

    next()
  }

  app.router.use(common)
  app.wsRouter.use(common)

  // Managed-view identity is produced only by code-server's own router. Never
  // forward values supplied by a browser to the embedded VS Code server.
  const stripManagedViewHeaders: express.RequestHandler = (req, _res, next) => {
    delete req.headers["x-kk-managed-view"]
    delete req.headers["x-kk-view-id"]
    delete req.headers["x-kk-binding-epoch"]
    delete req.headers["x-kk-previous-binding-epoch"]
    delete req.headers["x-kk-managed-view-base"]
    delete req.headers["x-kk-workspace-path"]
    next()
  }
  app.router.use(stripManagedViewHeaders)
  app.wsRouter.use(stripManagedViewHeaders)

  app.router.use(/.*/, async (req, res, next) => {
    // If we're handling TLS ensure all requests are redirected to HTTPS.
    // TODO: This does *NOT* work if you have a base path since to specify the
    // protocol we need to specify the whole path.
    if (args.cert && !(req.connection as tls.TLSSocket).encrypted) {
      return res.redirect(`https://${req.headers.host}${req.originalUrl}`)
    }
    next()
  })

  app.router.get(["/security.txt", "/.well-known/security.txt"], async (_, res) => {
    const resourcePath = path.resolve(rootPath, "src/browser/security.txt")
    res.set("Content-Type", getMediaMime(resourcePath))
    res.send(await fs.readFile(resourcePath))
  })

  app.router.get("/robots.txt", async (_, res) => {
    const resourcePath = path.resolve(rootPath, "src/browser/robots.txt")
    res.set("Content-Type", getMediaMime(resourcePath))
    res.send(await fs.readFile(resourcePath))
  })

  app.router.use("/", domainProxy.router)
  app.wsRouter.use("/", domainProxy.wsRouter.router)

  // Local management API and view-scoped browser traffic. Management uses its
  // own loopback token guard and JSON parser; view routes use the normal
  // code-server session auth plus the OPEN view binding.
  app.router.use(`${MANAGED_VIEW_PATH}/:viewId/:bindingEpoch`, managedViewRouters.router)
  app.wsRouter.use(`${MANAGED_VIEW_PATH}/:viewId/:bindingEpoch`, managedViewRouters.wsRouter)
  app.router.use("/__kk/ide", managementRouter)

  app.router.all("/proxy/:port{/*path}", async (req, res) => {
    await pathProxy.proxy(req, res)
  })
  app.wsRouter.get("/proxy/:port{/*path}", async (req) => {
    await pathProxy.wsProxy(req as unknown as WebsocketRequest)
  })
  // These two routes pass through the path directly.
  // So the proxied app must be aware it is running
  // under /absproxy/<someport>/
  app.router.all("/absproxy/:port{/*path}", async (req, res) => {
    await pathProxy.proxy(req, res, {
      passthroughPath: true,
      proxyBasePath: args["abs-proxy-base-path"],
    })
  })
  app.wsRouter.get("/absproxy/:port{/*path}", async (req) => {
    await pathProxy.wsProxy(req as unknown as WebsocketRequest, {
      passthroughPath: true,
      proxyBasePath: args["abs-proxy-base-path"],
    })
  })

  // Reject compressed request bodies so unauthenticated requests cannot reach
  // the zlib/Brotli decoders. Browsers never compress request bodies.
  app.router.use(express.json({ inflate: false }))
  app.router.use(express.urlencoded({ extended: true, inflate: false }))

  const appIcon = args["app-icon"]
  if (appIcon) {
    // Every page links to the bundled icons, including VS Code's workbench, so
    // serving the custom icon in their place replaces it everywhere.
    app.router.get(
      bundledIconPaths.map((iconPath) => `/_static/${iconPath}`),
      (_, res) => res.sendFile(appIcon.path, { dotfiles: "allow" }),
    )
  }

  app.router.use("/_static", createStaticHandler())

  app.router.use("/healthz", health.router)
  app.wsRouter.use("/healthz", health.wsRouter.router)

  if (args.auth === AuthType.Password) {
    app.router.use("/login", login.router)
    app.router.use("/logout", logout.router)
  } else {
    app.router.all("/login", (req, res) => redirect(req, res, "/", {}))
    app.router.all("/logout", (req, res) => redirect(req, res, "/", {}))
  }

  app.router.use("/update", update.router)

  // For historic reasons we also load at /vscode because the root was replaced
  // by a plugin in v1 of Coder.  The plugin system (which was for internal use
  // only) has been removed, but leave the additional route for now.
  for (const routePrefix of ["/vscode", "/"]) {
    app.router.use(routePrefix, vscode.router)
    app.wsRouter.use(routePrefix, vscode.wsRouter.router)
  }

  app.router.use(() => {
    throw new HttpError("Not Found", HttpCode.NotFound)
  })

  app.router.use(errorHandler)
  app.wsRouter.use(wsErrorHandler)

  return {
    disposeRoutes: () => {
      heart.dispose()
      managedViewManager.dispose()
      managedViewRouters.dispose()
      vscode.dispose()
    },
    heart,
  }
}
