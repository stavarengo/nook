// Reloads pages that never open the app WebSocket after a new deploy.
import "./client/version-watch.js";
// Registers the app's tagged handlers as WebMCP tools when the browser supports it.
import "./client/webmcp.js";
export { canAccessApp, decodeIdentityClaims } from "./client/internal.js";
export type { AuthValue, IdentityClaims } from "./client/internal.js";
export { getIdentity, retryAuth, SignIn, signIn, signOut, useAuth } from "./client/auth.js";
export { ErrorBoundary } from "./client/error-boundary.js";
export type { ErrorBoundaryProps } from "./client/error-boundary.js";
export { Link, navigate, Route, Router, Routes, useLocation, useNavigate, useParams } from "./client/router.js";
export { useAction, useMutation, usePaginatedQuery, useQuery } from "./client/hooks.js";
export type { PaginatedQueryResult } from "./client/hooks.js";
export { createClient } from "./client/create-client.js";
export type { NookClient } from "./client/create-client.js";
export { storage } from "./client/storage.js";
export type { StorageClient, UploadedObject } from "./client/storage.js";
