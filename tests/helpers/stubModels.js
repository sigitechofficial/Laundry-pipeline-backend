'use strict';

/**
 * Unit tests run in CI with no database and no config/config.json, so
 * require('../models') would fail. Call this BEFORE requiring code that loads
 * the models: it puts a stand-in in the require cache where every model is a
 * plain object (a test sets the methods it needs, e.g.
 * models.appRelease.findOne = async () => row). A method nobody set throws, so
 * a test never reaches a real database by accident.
 */

const path = require('path');

module.exports = function stubModels() {
    const modelsPath = require.resolve(path.join(__dirname, '..', '..', 'models'));
    const cached = require.cache[modelsPath];
    if (cached && cached.exports && cached.exports.__stub) return cached.exports;

    const models = {};
    const stub = new Proxy(models, {
        get(target, name) {
            if (name === '__stub') return true;
            if (typeof name === 'symbol') return undefined;
            if (!(name in target)) {
                target[name] = new Proxy({}, {
                    get(obj, prop) {
                        if (typeof prop === 'symbol' || prop === 'then') return undefined;
                        if (!(prop in obj)) {
                            return () => {
                                throw new Error(`stubModels: ${String(name)}.${String(prop)} is not stubbed`);
                            };
                        }
                        return obj[prop];
                    },
                });
            }
            return target[name];
        },
    });
    require.cache[modelsPath] = { id: modelsPath, filename: modelsPath, loaded: true, exports: stub };
    return stub;
};
