import { Component, type ReactNode } from 'react';
import { Notice } from './ui';

/** Keeps a rendering bug on one page from blanking the whole app; shows what broke instead. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error?: Error }> {
    state: { error?: Error } = {};

    static getDerivedStateFromError(error: Error) {
        return { error };
    }

    render() {
        if (!this.state.error) return this.props.children;
        return (
            <div className="wrap narrow">
                <Notice tone="bad" title="This page hit an error">
                    <span className="detail">{this.state.error.message}</span>
                    <div className="row" style={{ marginTop: 8 }}>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => window.location.reload()}>
                            Reload the page
                        </button>
                    </div>
                </Notice>
            </div>
        );
    }
}
