Object.assign(globalThis, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) })
Object.assign(globalThis, { IntersectionObserver: class { observe() {} disconnect() {} unobserve() {} } })
