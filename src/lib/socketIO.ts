import path from 'node:path';
import type { Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import cookieParser from 'cookie-parser';
import type SocketIOConnection from 'socket.io';

import {
    SocketCommon,
    SocketCommands,
    type Store,
    type SocketSubscribeTypes,
    type SocketIoOptions,
    type InternalStorageToken,
} from '@iobroker/socket-classes';
import type { Socket as WebSocketClient, SocketACL, SocketIO as WebSocketServer } from '@iobroker/ws-server';
import type { CommandsPermissionsObject } from '@iobroker/types/build/types.js';

export type Server = HttpServer | HttpsServer;

interface SocketIoExtended extends SocketIOConnection.Socket {
    _secure: boolean | undefined;
    _acl: SocketACL | undefined;
    _sessionID: string | undefined;
    _lastActivity: number | undefined;
    _sessionTimer: NodeJS.Timeout | undefined;
}

// From settings used only secure, auth and crossDomain
/**
 * Extension of SocketCommon that specifically implements the server-side
 * socket.io logic for ioBroker. This class manages connected socket.io clients,
 * authenticates them, updates session states, and handles publishing internal
 * events outwards via socket.io.
 */
export class SocketIO extends SocketCommon {
    /**
     * Internal store for ioBroker session ID mapping.
     */
    store: Store | null = null;
    /**
     * The secret used for cookie signing and session validation.
     */
    secret: string = '';

    /**
     * Tells `SocketCommon` whether it must skip closing the socket itself.
     * This class manages disconnects on its own (it calls `socket.disconnect()` from the
     * auth middleware and session handling), so the base class must not also call
     * `socket.close()` on re-authentication.
     *
     * @returns True, so `SocketCommon` does not close these sockets on its own.
     */
    __getIsNoDisconnect(): boolean {
        return true;
    }

    /**
     * Initializes the socket authentication middleware for socket.io if auth is enabled.
     * Extracts session or user credentials, validates them against the ioBroker system,
     * and constructs the internal ACL (Access Control List) for the socket connection.
     *
     * @param authOptions Object containing optional checkUser callback and session store configurations.
     * @param authOptions.secret Authentication secret.
     * @param authOptions.store Session store.
     * @param authOptions.checkUser Optional callback to verify user credentials.
     */
    __initAuthentication(authOptions: {
        secret: string;
        store: Store;
        checkUser?: (
            user: string,
            pass: string,
            cb: (
                error: Error | null,
                result?: {
                    logged_in: boolean;
                    user?: string;
                },
            ) => void,
        ) => void;
    }): void {
        this.secret = authOptions.secret;
        const socketIoServer = this.server as unknown as SocketIOConnection.Server;

        if (authOptions.store && !this.store) {
            this.store = authOptions.store;
        } else if (!authOptions.store && this.store) {
            authOptions.store = this.store;
        }

        socketIoServer?.use((socket, next) => {
            const socketIo = socket as unknown as SocketIoExtended;
            if (!socketIo.request._query.user || !socketIo.request._query.pass) {
                this.__getUserFromSocket(socket as unknown as WebSocketClient, (err, user) => {
                    if (err || !user) {
                        socketIo.emit(SocketCommon.COMMAND_RE_AUTHENTICATE);
                        this.adapter.log.error(`socket.io [use] ${err || 'User not found'}`);
                        socketIo.disconnect();
                    } else {
                        this.#grantPermissions(socketIo, user, next);
                    }
                });
            } else {
                void this.adapter.checkPassword(
                    socketIo.request._query.user,
                    socketIo.request._query.pass,
                    (res: boolean, userId?: string): void => {
                        if (res) {
                            this.adapter.log.debug(`Logged in: ${socketIo.request._query.user}`);
                            // The ACL must be set here: without it `SocketCommon._initSocket` resolves the user
                            // a second time with `__getUserFromSocket`, where a session cookie of the browser
                            // wins over the credentials. If that session is gone, the socket ends up with an
                            // empty ACL and every command fails with `No permission for ""`.
                            // `checkPassword` reports the ID it resolved the name to (it also accepts the display name)
                            this.#grantPermissions(socketIo, userId || socketIo.request._query.user, next);
                        } else {
                            this.adapter.log.warn(`Invalid password or user name: ${socketIo.request._query.user}`);
                            socketIo.emit(SocketCommon.COMMAND_RE_AUTHENTICATE);
                            next(new Error('Invalid password or user name'));
                        }
                    },
                );
            }
        });
    }

    /**
     * Marks an authenticated socket as secure, calculates the permissions of its user, merges them with
     * the whitelist of the client address and lets the handshake continue.
     *
     * @param socketIo The socket that was authenticated.
     * @param user Name or ID of the user, with or without the `system.user.` prefix.
     * @param next Continuation of the socket.io middleware chain.
     */
    #grantPermissions(socketIo: SocketIoExtended, user: string, next: (err?: Error) => void): void {
        const userId = user.startsWith('system.user.') ? user : `system.user.${user}`;
        socketIo._secure = true;
        void this.adapter.calculatePermissions(
            userId,
            SocketCommands.COMMANDS_PERMISSIONS as CommandsPermissionsObject,
            (acl: SocketACL): void => {
                const address = this.__getClientAddress(socketIo as unknown as WebSocketClient);
                socketIo._acl = SocketCommon._mergeACLs(address.address, acl, this.settings.whiteListSettings);
                next();
            },
        );
    }

    /**
     * Extracts the user context from a socket connection. This evaluates `access_token`
     * from cookies, the `connect.sid` cookie, and traditional query parameters, translating
     * into an ioBroker user context.
     *
     * @param socket The incoming websocket client.
     * @param callback Callback executed with error text, user name, and token expiration time.
     */
    __getUserFromSocket(
        socket: WebSocketClient,
        callback: (error: string | null, user?: string, expirationTime?: number) => void,
    ): void {
        const socketIo = socket as unknown as SocketIoExtended;
        let wait = false;
        try {
            let accessToken: string | undefined;
            const textCookie: string | undefined =
                socketIo.handshake.query['connect.sid'] || socketIo.handshake.headers.cookie;
            let cookie: string | undefined;
            if (textCookie) {
                cookie = decodeURIComponent(textCookie);
            }
            if (!socketIo.request || !socketIo.request._query?.user) {
                if (cookie) {
                    const accessTokens = cookie.split(';').find(c => c.trim().startsWith('access_token='));
                    accessToken = accessTokens?.split('=')[1];
                }
                if (!accessToken) {
                    accessToken = socketIo.request?._query?.access_token;
                }
            }

            if (accessToken) {
                wait = true;
                void this.store?.get(`a:${accessToken}`, (err: Error, token: any): void => {
                    const tokenData = token as InternalStorageToken;
                    if (err) {
                        this.adapter.log.error(`Cannot get token: ${err}`);
                        callback('Cannot get token');
                    } else if (!tokenData?.user) {
                        this.adapter.log.error('No session found');
                        callback('No session found');
                    } else {
                        callback(null, tokenData.user, tokenData.aExp);
                    }
                });
            }

            if (!wait && cookie) {
                const m = cookie.match(/connect\.sid=(.+)/);
                if (m || socketIo.handshake.query['connect.sid']) {
                    let sessionID;

                    // If session cookie exists
                    if (socketIo.handshake.query['connect.sid']) {
                        sessionID = cookieParser.signedCookie(socketIo.handshake.query['connect.sid'], this.secret);
                    } else {
                        const c = m![1].split(';')[0];
                        sessionID = cookieParser.signedCookie(c, this.secret);
                    }
                    if (sessionID) {
                        // Get user for session
                        wait = true;
                        this.store?.get(
                            sessionID,
                            (
                                _err: Error | null,
                                obj?: {
                                    cookie: {
                                        originalMaxAge: number;
                                        expires: string;
                                        httpOnly: boolean;
                                        path: string;
                                    };
                                    passport: {
                                        user: string;
                                    };
                                },
                            ): void => {
                                if (obj?.passport?.user) {
                                    socketIo._sessionID = sessionID;
                                    if (typeof callback === 'function') {
                                        callback(
                                            null,
                                            obj.passport.user,
                                            obj.cookie.expires ? new Date(obj.cookie.expires).getTime() : 0,
                                        );
                                    } else {
                                        this.adapter.log.warn('[_getUserFromSocket] Invalid callback');
                                    }
                                } else {
                                    if (typeof callback === 'function') {
                                        callback('unknown user');
                                    } else {
                                        this.adapter.log.warn('[_getUserFromSocket] Invalid callback');
                                    }
                                }
                            },
                        );
                    }
                }
            }

            if (!wait) {
                const user: string | undefined = socketIo.request._query.user;
                const pass: string | undefined = socketIo.request._query.pass;

                if (user && pass) {
                    wait = true;
                    void this.adapter.checkPassword(user, pass, (res: boolean): void => {
                        if (res) {
                            this.adapter.log.debug(`Logged in: ${user}`);
                            if (typeof callback === 'function') {
                                callback(null, user, 0);
                            } else {
                                this.adapter.log.warn('[_getUserFromSocket] Invalid callback');
                            }
                        } else {
                            this.adapter.log.warn(`Invalid password or user name: ${user}`);
                            if (typeof callback === 'function') {
                                callback('unknown user_');
                            } else {
                                this.adapter.log.warn('[_getUserFromSocket] Invalid callback');
                            }
                        }
                    });
                }
            }
        } catch (e) {
            this.adapter.log.error(e);
            // Reset wait so the callback is still resolved if an exception was thrown
            // after an async branch already set wait=true (otherwise the caller would hang).
            wait = false;
        }

        if (!wait) {
            callback('Cannot detect user');
        }
    }

    /**
     * Determines the physical client IP address and port from the socket connection state.
     *
     * @param socket The connected web socket client.
     * @returns An AddressInfo object describing the client's network presence.
     */
    __getClientAddress(socket: WebSocketClient): AddressInfo {
        const socketIo = socket as unknown as SocketIoExtended;
        let address: any;
        if (socketIo.handshake) {
            address = socketIo.handshake.address;
        }
        if (!address && socketIo.request?.connection) {
            address = socketIo.request.connection.remoteAddress;
        }
        if (address) {
            if (typeof address !== 'object') {
                return {
                    address,
                    family: address.includes(':') ? 'IPv6' : 'IPv4',
                    port: 0,
                };
            }
            return address;
        }
        throw new Error('Cannot detect client address');
    }

    /**
     * Re-validates the session TTL and user access token if available. Disconnects the socket
     * if the session expired or extends the internal session timer.
     *
     * @param socket The connected web socket client.
     * @returns True if the session was successfully updated and is still valid, else false.
     */
    __updateSession(socket: WebSocketClient): boolean {
        const socketIo = socket as unknown as SocketIoExtended;
        if (socket._sessionExpiresAt) {
            // Check socket expiration time
            if (socket._sessionExpiresAt < Date.now() - 10_000) {
                // If less than 10 seconds, then recheck the socket
                const accessToken = socket.conn.request.headers?.cookie
                    ?.split(';')
                    .find(c => c.trim().startsWith('access_token='));

                if (accessToken) {
                    const tokenStr = accessToken.split('=')[1];
                    void this.store?.get(`a:${tokenStr}`, (err: Error, token: any): void => {
                        const tokenData = token as InternalStorageToken;
                        if (err) {
                            this.adapter.log.error(`Cannot get token: ${err}`);
                        } else if (!tokenData?.user) {
                            this.adapter.log.error('No session found');
                        } else {
                            socket._sessionExpiresAt = tokenData.aExp;
                        }
                    });
                }
            }
            return socket._sessionExpiresAt > Date.now();
        }

        if (socketIo?._sessionID) {
            const time = Date.now();
            if (socketIo._lastActivity && time - socketIo._lastActivity > (this.settings.ttl || 3600) * 1000) {
                socketIo.emit(SocketCommon.COMMAND_RE_AUTHENTICATE);
                socketIo.disconnect();
                return false;
            }
            socketIo._lastActivity = time;
            socketIo._sessionTimer ||= setTimeout(() => {
                socketIo._sessionTimer = undefined;
                this.store?.get(
                    socketIo._sessionID!,
                    (
                        _err: Error | null,
                        obj?: {
                            cookie: {
                                originalMaxAge: number;
                                expires: string;
                                httpOnly: boolean;
                                path: string;
                            };
                            passport: {
                                user: string;
                            };
                        },
                    ): void => {
                        if (obj) {
                            void this.adapter.setSession(socketIo._sessionID || '', this.settings.ttl || 3600, obj);
                        } else {
                            socketIo.emit(SocketCommon.COMMAND_RE_AUTHENTICATE);
                            socketIo.disconnect();
                        }
                    },
                );
            }, 60000);
        }
        return true;
    }

    /**
     * Retrieves the tracking session ID for a socket connection.
     *
     * @param socket The connected web socket client.
     * @returns The session ID string or null if none available.
     */
    __getSessionID(socket: WebSocketClient): string | null {
        const socketIo: SocketIoExtended = socket as unknown as SocketIoExtended;
        return socketIo.conn.request.sessionID || socketIo._sessionID || null;
    }

    /**
     * Internal initializer to start the actual socket.io server. Wraps `SocketCommon.start`.
     * Applies the necessary hack for node paths with socket.io resolution.
     *
     * @param server The HTTP/HTTPS server instance.
     * @param socketClass The socket.io class to be attached.
     * @param authOptions Authentication settings and session store.
     * @param authOptions.store Session store.
     * @param authOptions.secret Authentication secret for cookies.
     * @param authOptions.checkUser Callback for checking users credentials.
     * @param socketOptions Raw socket.io options for connection behavior.
     */
    start(
        server: Server,
        socketClass: typeof WebSocketServer,
        authOptions: {
            store: Store;
            secret: string;
            checkUser?: (
                user: string,
                pass: string,
                cb: (
                    error: Error | null,
                    result?: {
                        logged_in: boolean;
                        user?: string;
                    },
                ) => void,
            ) => void;
        },
        socketOptions?: SocketIoOptions,
    ): void {
        // Only socket.io 2.x is supported. The module export of socket.io 3.x/4.x is a factory with `.Server`
        // and without `.listen`. Getting it means that the caller resolved a wrong socket.io from a hoisted
        // node_modules (see ioBroker.socketio#302), and socket.io 2.x clients could not connect to it anyway.
        const socketModule = socketClass as unknown as { listen?: unknown; Server?: unknown } | undefined;
        if (socketModule && typeof socketModule.listen !== 'function' && typeof socketModule.Server === 'function') {
            throw new Error(
                'socket.io 2.x is required, but socket.io 3.x/4.x was given. Please reinstall the adapter, so that its own socket.io 2.x is used',
            );
        }

        // is required only for socket.io@2.x
        //
        // WORKAROUND for socket.io issue #3555 (https://github.com/socketio/socket.io/issues/3555)
        // needed until socket.io update is release which incorporates PR #3557
        //
        // Problem: Socket.io always search "upwards" for their client files and not in its own node_modules
        //
        // Solution: We hook on path.resolve to correctly handle the relevant case
        //
        const pathResolve: (...paths: string[]) => string = path.resolve;

        // do not make this function with => (lambda)
        const pathResolveHooked = function (...args: string[]): string {
            //console.log('arguments: ' + arguments.length + ': ' + arguments[0] + ' - ' + arguments[1] + ' - ' + arguments[2]);
            if (
                args.length === 3 &&
                args[1] === './../../' &&
                args[2].startsWith('socket.io-client/dist/socket.io.js')
            ) {
                path.resolve = pathResolve; // reset because require.resolve also uses path.resolve internally
                // We want to have the same client files as provided by socket.io
                // So lookup socket.io first ...
                const socketIoDir = require.resolve('socket.io');
                // ... and then from their (with normally unneeded fallback to "us")
                // we look up the client library
                const clientPath = require.resolve('socket.io-client', {
                    paths: [path.dirname(socketIoDir), __dirname],
                });
                // console.log('1: ' + clientPath);
                path.resolve = pathResolveHooked; // and restore to hooked one again
                return path.normalize(path.join(path.dirname(clientPath), '..', '..', args[2]));
            }
            // if not our special case, just pass request through to original resolve logic
            return pathResolve(...args);
        };

        socketOptions ||= {
            pingTimeout: 120000,
            pingInterval: 30000,
        };
        path.resolve = pathResolveHooked; // hook path.resolve

        // force using only websockets
        if (this.settings.forceWebSockets) {
            // socket.io 4.x
            socketOptions.transports = ['websocket'];
        }
        if (this.settings.compatibilityV2 !== false) {
            // socket.io 4.x
            socketOptions.allowEIO3 = true;
        }

        // Name the session cookie of the transport itself (not `connect.sid`).
        // Both generations read `name` from this object and hand the object itself to
        // `cookie.serialize()` as its options: socket.io 4.x/engine.io 6 does it always, socket.io
        // 2.x/engine.io 3 whenever `cookie` is an object. The flat `cookieName`/`cookieHttpOnly`/
        // `cookiePath` spelling of the type belongs to the *top level* of the engine.io 3 options,
        // so nesting it here would send a cookie literally named "undefined".
        socketOptions.cookie = {
            name: 'io',
            httpOnly: false,
            path: '/',
        } as unknown as SocketIoOptions['cookie'];

        super.start(server, socketClass, authOptions, socketOptions);

        // force using only websockets (Only socket.io 2.x)
        if (this.settings.forceWebSockets) {
            // @ts-expect-error
            this.server?.set?.('transports', ['websocket']);
        }
        // set max size of the message (Only socket.io 2.x)
        if (socketOptions.maxHttpBufferSize) {
            // @ts-expect-error
            this.server?.set?.('destroy buffer size', socketOptions.maxHttpBufferSize);
        }
        // for socket.io 3.x
        // socketOptions.maxHttpBufferSize && this.server?.set?.('maxHttpBufferSize', socketOptions.maxHttpBufferSize);

        if (pathResolve) {
            path.resolve = pathResolve; // restore path.resolve if we monkeypatched it
        }
    }

    /**
     * Notifies all connected sockets of an updated data point object or state, if they
     * are subscribed to that category/namespace.
     *
     * @param type Subscription category (e.g. stateChange, fileChange).
     * @param id Fully qualified ID of the changed item.
     * @param obj The updated payload details.
     */
    publishAll(type: SocketSubscribeTypes, id: string, obj: ioBroker.Object | ioBroker.State | null | undefined): void {
        if (id === undefined) {
            // an undefined id would be offered to every subscription pattern, so do not publish it
            this.adapter.log.warn('publishAll called with undefined id');
            return;
        }

        if (this.server?.sockets) {
            const sockets = this.server.sockets.sockets || this.server.sockets.connected;

            // this could be an object or array
            const socketIds = Object.keys(sockets);
            for (const sid of socketIds) {
                const socket = (sockets as Record<string, any>)[sid];
                if (this.publish(socket, type, id, obj)) {
                    this.__updateSession(socket);
                }
            }
        }
    }

    /**
     * Notifies all connected sockets of an incoming file modification.
     *
     * @param id The ID base path mapping the file context.
     * @param fileName The actual uploaded/edited/deleted filename.
     * @param size Number of bytes, or null if deleted.
     */
    publishFileAll(id: string, fileName: string, size: number | null): void {
        if (id === undefined) {
            // an undefined id would be offered to every subscription pattern, so do not publish it
            this.adapter.log.warn('publishFileAll called with undefined id');
            return;
        }

        if (this.server?.sockets) {
            const sockets = this.server.sockets.sockets || this.server.sockets.connected;

            // this could be an object or array
            const socketIds = Object.keys(sockets);
            for (const sid of socketIds) {
                const socket = (sockets as Record<string, any>)[sid];
                if (this.publishFile(socket, id, fileName, size)) {
                    this.__updateSession(socket);
                }
            }
        }
    }

    /**
     * Broadcasts an instance-to-instance message exclusively to the matching sid
     * (the single web socket client connection).
     *
     * @param sourceInstance Issuing adapter or vis instance.
     * @param messageType Type of internal operation/message.
     * @param sid Match criteria for the target client socket identifier.
     * @param data Transmitted payload.
     */
    publishInstanceMessageAll(sourceInstance: string, messageType: string, sid: string, data: any): void {
        if (this.server?.sockets) {
            const sockets = this.server.sockets.sockets || this.server.sockets.connected;

            // this could be an object or array
            const socketIds = Object.keys(sockets);
            for (const id of socketIds) {
                const socket = (sockets as Record<string, any>)[id];
                if (socket.id === sid) {
                    if (this.publishInstanceMessage(socket, sourceInstance, messageType, data)) {
                        this.__updateSession(socket);
                    }
                }
            }
        }
    }
}
