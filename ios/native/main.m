#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#include <stdio.h>
#include <stdlib.h>
#include "vista.h"

#if VISTA_IOS_SMOKE
#include <notify.h>

static BOOL vistaScrollTest(void) {
    return [NSProcessInfo.processInfo.environment[@"VISTA_IOS_SCROLL_TEST"] isEqualToString:@"1"];
}

// One-way XCTest receipts from UIKit, never a command to manipulate the picker.
static void vistaPickerReceipt(const char *name) {
    if ([NSProcessInfo.processInfo.environment[@"VISTA_IOS_DOWNLOAD_TEST"] isEqualToString:@"1"]) {
        notify_post(name);
        fprintf(stdout, "VISTA_PICKER_STAGE %s\n", name);
        fflush(stdout);
    }
}

@interface VistaSmokeReceipt : NSObject <WKScriptMessageHandler>
@end
@implementation VistaSmokeReceipt
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if (!message.frameInfo.isMainFrame || ![message.body isKindOfClass:NSString.class]) return;
    if ([message.body isEqualToString:@"TOUCH original-link"])
        vistaPickerReceipt("cn.willvar.vista.test.download-touch");
    fprintf(stdout, "VISTA_IOS_SMOKE %s\n", [(NSString *)message.body UTF8String]);
    fflush(stdout);
}
@end

// Observe input only on this simulator fixture; never consume a UIKit event.
@interface VistaDownloadProbeWindow : UIWindow
@property(nonatomic) NSUInteger recordedTouches;
@end
@implementation VistaDownloadProbeWindow
- (void)sendEvent:(UIEvent *)event {
    if (event.type == UIEventTypeTouches && self.recordedTouches < 16) {
        for (UITouch *touch in event.allTouches) {
            const char *stage = touch.phase == UITouchPhaseBegan ? "begin" :
                touch.phase == UITouchPhaseEnded ? "end" :
                touch.phase == UITouchPhaseCancelled ? "cancel" : NULL;
            if (!stage || touch.window != self) continue;
            UIView *hit = touch.view;
            BOOL resolved = hit != nil;
            while (hit && ![hit isKindOfClass:WKWebView.class]) hit = hit.superview;
            fprintf(stdout, "VISTA_IOS_INPUT native-%s %s\n", stage, hit ? "webview" : resolved ? "other" : "unknown");
            fflush(stdout);
            if (++self.recordedTouches == 16) break;
        }
    }
    [super sendEvent:event];
}
@end
#endif

@interface VistaController : UIViewController <WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, UIDocumentPickerDelegate>
@property(nonatomic, strong) WKWebView *web;
@property(nonatomic, strong) NSURL *origin;
@property(nonatomic, strong) UIView *startupCover;
@property(nonatomic, strong) UILabel *status;
@property(nonatomic, strong) UIButton *retry;
@property(nonatomic, strong) NSURLRequest *originalRequest;
@property(nonatomic, strong) WKDownload *originalDownload;
@property(nonatomic, strong) NSURL *originalDirectory;
@property(nonatomic, strong) NSURL *originalFile;
@property(nonatomic) BOOL preparing;
@property(nonatomic) NSUInteger preparation;
@property(nonatomic) BOOL backgrounded;
@property(nonatomic) BOOL reloadAfterPrepare;
@property(nonatomic) BOOL awaitingFirstScreen;
- (void)showFirstScreen:(NSUInteger)attempt;
- (void)showStartupLoadFailure;
- (void)startOriginalDownload:(NSString *)path;
- (void)showOriginalDownloadFailure;
- (void)prepareVista;
- (void)setVistaForeground:(BOOL)foreground;
- (BOOL)isLocal:(NSURL *)url;
@end

// The content controller retains its handler; do not retain the view in return.
@interface VistaPageHandler : NSObject <WKScriptMessageHandler>
@property(nonatomic, weak) VistaController *controller;
@end
@implementation VistaPageHandler
- (void)userContentController:(WKUserContentController *)content didReceiveScriptMessage:(WKScriptMessage *)message {
    VistaController *controller = self.controller;
    if (!message.frameInfo.isMainFrame || message.webView != controller.web
        || ![controller isLocal:message.frameInfo.request.URL]) return;
    if ([message.name isEqualToString:@"vistaPageReady"] && [message.body isKindOfClass:NSNumber.class]) {
        [controller showFirstScreen:[(NSNumber *)message.body unsignedIntegerValue]];
    } else if ([message.name isEqualToString:@"vistaReconnect"] && !controller.awaitingFirstScreen) {
        [controller prepareVista];
    } else if ([message.name isEqualToString:@"vistaDownloadOriginal"] && [message.body isKindOfClass:NSString.class]) {
#if VISTA_IOS_SMOKE
        vistaPickerReceipt("cn.willvar.vista.test.download-bridge");
#endif
        [controller startOriginalDownload:message.body];
    }
}
@end

@implementation VistaController
- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.systemBackgroundColor;
    self.startupCover = [[UIView alloc] initWithFrame:self.view.bounds];
    self.startupCover.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.startupCover.backgroundColor = self.view.backgroundColor;
    [self.view addSubview:self.startupCover];
    self.status = [[UILabel alloc] init];
    self.status.translatesAutoresizingMaskIntoConstraints = NO;
    self.status.text = NSLocalizedString(@"Starting Vista…", nil);
    self.status.textAlignment = NSTextAlignmentCenter;
    self.status.numberOfLines = 0;
    [self.startupCover addSubview:self.status];
    self.retry = [UIButton buttonWithType:UIButtonTypeSystem];
    self.retry.translatesAutoresizingMaskIntoConstraints = NO;
    [self.retry setTitle:NSLocalizedString(@"Retry", nil) forState:UIControlStateNormal];
    [self.retry addTarget:self action:@selector(prepareVista) forControlEvents:UIControlEventTouchUpInside];
    self.retry.hidden = YES;
    [self.startupCover addSubview:self.retry];
    [NSLayoutConstraint activateConstraints:@[
        [self.status.centerYAnchor constraintEqualToAnchor:self.view.centerYAnchor],
        [self.status.leadingAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.leadingAnchor constant:20],
        [self.status.trailingAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.trailingAnchor constant:-20],
        [self.retry.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.retry.topAnchor constraintEqualToAnchor:self.status.bottomAnchor constant:8],
        [self.retry.heightAnchor constraintGreaterThanOrEqualToConstant:44],
        [self.retry.widthAnchor constraintGreaterThanOrEqualToConstant:44],
    ]];
    [self prepareVista];
}

- (void)setVistaForeground:(BOOL)foreground {
    self.backgrounded = !foreground;
    VistaSetForeground(foreground ? 1 : 0);
    if (foreground) {
        [self prepareVista];
    } else {
        // A pre-lock WebKit completion must not consume the next wakeup.
        self.preparation++;
        self.preparing = NO;
        self.awaitingFirstScreen = NO;
    }
}

- (void)prepareVista {
    if (!self.isViewLoaded || self.backgrounded || self.preparing) return;
    self.preparing = YES;
    self.retry.hidden = YES;
    if (!self.startupCover.hidden) self.status.text = NSLocalizedString(@"Starting Vista…", nil);
    NSUInteger preparation = ++self.preparation;
    NSString *home = NSHomeDirectory();
    NSString *release = UIDevice.currentDevice.systemVersion;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        char *origin = NULL, *cookie = NULL;
        char *failure = VistaStart((char *)home.fileSystemRepresentation, (char *)release.UTF8String, &origin, &cookie);
        NSURL *url = origin ? [NSURL URLWithString:@(origin)] : nil;
        NSString *header = cookie ? @(cookie) : nil;
        BOOL portInUse = failure && [@(failure) isEqualToString:@"port-in-use"];
        free(failure);
        free(origin);
        free(cookie);
        dispatch_async(dispatch_get_main_queue(), ^{
            if (preparation == self.preparation) [self openVista:url cookie:header portInUse:portInUse preparation:preparation];
        });
    });
}

- (void)openVista:(NSURL *)url cookie:(NSString *)header portInUse:(BOOL)portInUse preparation:(NSUInteger)preparation {
    NSHTTPCookie *cookie = url && header ? [NSHTTPCookie cookiesWithResponseHeaderFields:@{@"Set-Cookie": header} forURL:url].firstObject : nil;
    if (!cookie.isHTTPOnly) {
        self.preparing = NO;
        // Do not leave an old page connected to an origin Vista failed to bind.
        self.origin = nil;
        [self.web removeObserver:self forKeyPath:@"themeColor"];
        self.web.navigationDelegate = nil;
        self.web.UIDelegate = nil;
        [self.web stopLoading];
        [self.web removeFromSuperview];
        self.web = nil;
        self.status.text = portInUse
            ? NSLocalizedString(@"The local port Vista needs is in use. Close the other app using it and try again.", nil)
            : NSLocalizedString(@"Vista could not start.", nil);
        self.awaitingFirstScreen = NO;
        self.startupCover.hidden = NO;
        self.retry.hidden = NO;
        [self setNeedsStatusBarAppearanceUpdate];
        return;
    }
    NSURL *previous = [self isLocal:self.web.URL] ? self.web.URL : nil;
    BOOL sameOrigin = [self.origin isEqual:url];
    self.origin = url;
    if (!self.web) [self createWebView];
    WKWebView *web = self.web;
    if (!self.startupCover.hidden) {
        self.awaitingFirstScreen = YES;
        // Readiness is signaled by the mounted page, not assumed after a delay.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            if (preparation == self.preparation && self.awaitingFirstScreen) [self showStartupLoadFailure];
        });
    }
    [web.configuration.websiteDataStore.httpCookieStore setCookie:cookie completionHandler:^{
        if (preparation != self.preparation) return;
        self.preparing = NO;
        BOOL reload = self.reloadAfterPrepare;
        self.reloadAfterPrepare = NO;
        if (sameOrigin && !reload && self.startupCover.hidden && [self isLocal:web.URL]) {
            // Reconnect after WebKit has the app cookie, not during suspension.
            [web evaluateJavaScript:@"window.dispatchEvent(new Event('vista:ios-resume'))" completionHandler:nil];
            return;
        }
        NSURLComponents *target = previous ? [NSURLComponents componentsWithURL:previous resolvingAgainstBaseURL:NO] : nil;
        target.port = url.port;
#if VISTA_IOS_SMOKE
        if (vistaScrollTest()) {
            if (!target) target = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO];
            target.path = @"/assets/ios-scroll-ci/index.html";
            target.query = @"native-conversation-scroll=1";
        } else if ([NSProcessInfo.processInfo.environment[@"VISTA_IOS_DOWNLOAD_TEST"] isEqualToString:@"1"]) {
            if (!target) target = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO];
            target.query = @"native-original-download=1";
        }
#endif
        [web loadRequest:[NSURLRequest requestWithURL:target.URL ?: url]];
    }];
}

- (void)createWebView {
    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    VistaPageHandler *handler = [[VistaPageHandler alloc] init];
    handler.controller = self;
    [config.userContentController addScriptMessageHandler:handler name:@"vistaReconnect"];
    [config.userContentController addScriptMessageHandler:handler name:@"vistaPageReady"];
    [config.userContentController addScriptMessageHandler:handler name:@"vistaDownloadOriginal"];
    [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:
        @"window._vistaIOSApp = true;"
        "document.addEventListener('DOMContentLoaded', () => {"
        " document.documentElement.setAttribute('data-vista-ios-app', '');"
        " const viewport = document.querySelector('meta[name=viewport]');"
        " if (viewport) viewport.content += ',viewport-fit=cover';"
        "}, { once: true });"
        injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
#if VISTA_IOS_SMOKE
    if (!vistaScrollTest()) {
        [config.userContentController addScriptMessageHandler:[[VistaSmokeReceipt alloc] init] name:@"vistaSmoke"];
        NSString *script = [NSString stringWithContentsOfURL:[NSBundle.mainBundle URLForResource:@"smoke" withExtension:@"js"]
            encoding:NSUTF8StringEncoding error:nil];
        [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:script
            injectionTime:WKUserScriptInjectionTimeAtDocumentEnd forMainFrameOnly:YES]];
    }
#endif
    WKWebView *web = [[WKWebView alloc] initWithFrame:CGRectZero configuration:config];
    self.web = web;
    web.navigationDelegate = self;
    web.UIDelegate = self;
    web.allowsBackForwardNavigationGestures = YES;
    web.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    web.translatesAutoresizingMaskIntoConstraints = NO;
    self.startupCover.hidden = NO;
    web.accessibilityElementsHidden = YES;
    [self.view insertSubview:web belowSubview:self.startupCover];
    UIKeyboardLayoutGuide *keyboard = self.view.keyboardLayoutGuide;
    keyboard.usesBottomSafeArea = NO;
    [NSLayoutConstraint activateConstraints:@[
        [web.topAnchor constraintEqualToAnchor:self.view.topAnchor],
        [web.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [web.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [web.bottomAnchor constraintEqualToAnchor:keyboard.topAnchor],
    ]];
    [web addObserver:self forKeyPath:@"themeColor" options:0 context:NULL];
}

- (void)dealloc {
    [self.web removeObserver:self forKeyPath:@"themeColor"];
    if (self.originalDirectory) [NSFileManager.defaultManager removeItemAtURL:self.originalDirectory error:nil];
}

- (UIStatusBarStyle)preferredStatusBarStyle {
    CGFloat red, green, blue, alpha;
    if (self.startupCover.hidden && [self.web.themeColor getRed:&red green:&green blue:&blue alpha:&alpha]) {
        return red * .2126 + green * .7152 + blue * .0722 < .5 ? UIStatusBarStyleLightContent : UIStatusBarStyleDarkContent;
    }
    return UIStatusBarStyleDefault;
}

- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    if (object == self.web && [path isEqualToString:@"themeColor"]) [self setNeedsStatusBarAppearanceUpdate];
    else [super observeValueForKeyPath:path ofObject:object change:change context:context];
}

- (BOOL)isLocal:(NSURL *)url {
    return self.origin && !url.user && !url.password && [url.scheme isEqualToString:self.origin.scheme]
        && [url.host isEqualToString:self.origin.host] && [url.port isEqualToNumber:self.origin.port];
}

- (BOOL)isOriginalDownload:(NSURL *)url {
    if (![self isLocal:url] || ![url.query isEqualToString:@"download=1"] || url.fragment) return NO;
    NSString *path = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO].percentEncodedPath;
    if (!path.length) return NO;
    return [path rangeOfString:@"^(?:/(?:workspaces|profiles)/[a-f0-9-]{36})?/api/sessions/[A-Za-z0-9_-]{1,128}/(?:resources/[a-f0-9]{64}|messages/[A-Za-z0-9_-]{1,128}/images/[0-9]{1,6})$"
                       options:NSRegularExpressionSearch].location != NSNotFound;
}

- (void)webView:(WKWebView *)web decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    NSURL *url = action.request.URL;
    if ([self isLocal:url]) {
        decide([self isOriginalDownload:url] ? WKNavigationActionPolicyCancel : WKNavigationActionPolicyAllow);
        return;
    }
    decide(WKNavigationActionPolicyCancel);
    if (action.sourceFrame.isMainFrame && action.navigationType == WKNavigationTypeLinkActivated
        && ![url.host isEqualToString:self.origin.host]
        && ([url.scheme isEqualToString:@"https"] || [url.scheme isEqualToString:@"http"])) {
        [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
    }
}

- (void)webView:(WKWebView *)web decidePolicyForNavigationResponse:(WKNavigationResponse *)response
    decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
    NSURL *url = response.response.URL;
    if (web != self.web || ![self isLocal:url]) {
        decide(WKNavigationResponsePolicyCancel);
        return;
    }
    if (self.awaitingFirstScreen && response.isForMainFrame
        && [response.response isKindOfClass:NSHTTPURLResponse.class]
        && ((NSHTTPURLResponse *)response.response).statusCode >= 400) {
        [self showStartupLoadFailure];
        decide(WKNavigationResponsePolicyCancel);
        return;
    }
    decide(WKNavigationResponsePolicyAllow);
}

- (void)startOriginalDownload:(NSString *)path {
    if (self.originalRequest || self.backgrounded || !self.startupCover.hidden || self.presentedViewController
        || path.length > 512 || ![path hasPrefix:@"/"] || [path hasPrefix:@"//"]) return;
    WKWebView *web = self.web;
    NSURL *url = [NSURL URLWithString:path relativeToURL:self.origin].absoluteURL;
    if (![self isLocal:web.URL] || ![self isOriginalDownload:url]) return;
    NSURLRequest *request = [NSURLRequest requestWithURL:url cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:30];
    self.originalRequest = request;
#if VISTA_IOS_SMOKE
    vistaPickerReceipt("cn.willvar.vista.test.download-accepted");
#endif
    // Use the displayed page's authenticated WebKit session, not a private URL sent to Files.
    [web startDownloadUsingRequest:request completionHandler:^(WKDownload *download) {
        if (web != self.web || request != self.originalRequest) {
            [download cancel:nil];
            return;
        }
        self.originalDownload = download;
        download.delegate = self;
    }];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (request == self.originalRequest && !self.originalDownload && !self.originalFile) [self showOriginalDownloadFailure];
    });
}

- (void)download:(WKDownload *)download willPerformHTTPRedirection:(NSHTTPURLResponse *)response
      newRequest:(NSURLRequest *)request decisionHandler:(void (^)(WKDownloadRedirectPolicy))decide {
    decide(WKDownloadRedirectPolicyCancel);
    if (download == self.originalDownload) [self showOriginalDownloadFailure];
}

- (void)download:(WKDownload *)download decideDestinationUsingResponse:(NSURLResponse *)response
 suggestedFilename:(NSString *)filename completionHandler:(void (^)(NSURL *))complete {
    if (download != self.originalDownload || ![response.URL isEqual:self.originalRequest.URL]
        || ![response isKindOfClass:NSHTTPURLResponse.class] || ((NSHTTPURLResponse *)response).statusCode != 200) {
        complete(nil);
        if (download == self.originalDownload) [self showOriginalDownloadFailure];
        return;
    }
    NSFileManager *files = NSFileManager.defaultManager;
    NSURL *dir = [files.temporaryDirectory URLByAppendingPathComponent:NSUUID.UUID.UUIDString isDirectory:YES];
    if (![files createDirectoryAtURL:dir withIntermediateDirectories:NO attributes:nil error:nil]) {
        complete(nil);
        [self showOriginalDownloadFailure];
        return;
    }
    NSString *name = [[[filename lastPathComponent] componentsSeparatedByCharactersInSet:NSCharacterSet.controlCharacterSet] componentsJoinedByString:@"_"];
    if (!name.length || [name isEqualToString:@"."] || [name isEqualToString:@".."] || [name isEqualToString:@"/"]
        || [name lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > 255) name = @"attachment";
    self.originalDirectory = dir;
    self.originalFile = [dir URLByAppendingPathComponent:name isDirectory:NO];
    complete(self.originalFile);
}

- (void)clearOriginalDownload {
    self.originalRequest = nil;
    self.originalDownload = nil;
    if (self.originalDirectory) [NSFileManager.defaultManager removeItemAtURL:self.originalDirectory error:nil];
    self.originalDirectory = nil;
    self.originalFile = nil;
}

- (void)showOriginalDownloadFailure {
#if VISTA_IOS_SMOKE
    vistaPickerReceipt("cn.willvar.vista.test.download-failed");
#endif
    [self clearOriginalDownload];
    if (self.backgrounded || !self.view.window || self.presentedViewController) return;
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:NSLocalizedString(@"Could not save the original file.", nil)
        message:nil preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:NSLocalizedString(@"OK", nil) style:UIAlertActionStyleDefault handler:nil]];
    [self presentViewController:alert animated:YES completion:nil];
}

- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)data {
    if (download == self.originalDownload) [self showOriginalDownloadFailure];
}

- (void)downloadDidFinish:(WKDownload *)download {
    if (download != self.originalDownload) return;
    self.originalDownload = nil;
    if (!self.originalFile || self.backgrounded || !self.view.window || self.presentedViewController) {
        [self showOriginalDownloadFailure];
        return;
    }
    UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc] initForExportingURLs:@[self.originalFile] asCopy:YES];
    picker.delegate = self;
    // Keep the WebView out of the system picker's compact sheet layout.
    picker.modalPresentationStyle = UIModalPresentationFullScreen;
    void (^presented)(void) = nil;
#if VISTA_IOS_SMOKE
    vistaPickerReceipt("cn.willvar.vista.test.download-finished");
    presented = ^{ vistaPickerReceipt("cn.willvar.vista.test.files-presented"); };
#endif
    [self presentViewController:picker animated:YES completion:presented];
}

- (void)finishOriginalPicker:(UIDocumentPickerViewController *)picker {
    [self clearOriginalDownload];
    // Let the system begin its usual dismissal, and close only this picker if it remains presented.
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.presentedViewController == picker && !picker.isBeingDismissed) {
            [picker dismissViewControllerAnimated:YES completion:nil];
        }
    });
}

- (void)documentPicker:(UIDocumentPickerViewController *)picker didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls {
    [self finishOriginalPicker:picker];
#if VISTA_IOS_SMOKE
    vistaPickerReceipt("cn.willvar.vista.test.files-picked");
#endif
}

- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)picker {
    [self finishOriginalPicker:picker];
#if VISTA_IOS_SMOKE
    vistaPickerReceipt("cn.willvar.vista.test.files-cancelled");
#endif
}

- (WKWebView *)webView:(WKWebView *)web createWebViewWithConfiguration:(WKWebViewConfiguration *)config
    forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    if ([self isLocal:action.request.URL]) [web loadRequest:action.request];
    return nil;
}

- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)navigation {
    if (web != self.web || !self.awaitingFirstScreen || self.backgrounded || ![self isLocal:web.URL]) return;
    // The view is rendering under the native cover. Let the mounted page paint before removing it.
    NSString *signal = [NSString stringWithFormat:
        @"(() => {const root=document.documentElement;const ready=()=>{"
         "if(!root.hasAttribute('data-vista-page-ready'))return;observer.disconnect();"
         "requestAnimationFrame(()=>requestAnimationFrame(()=>window.webkit.messageHandlers.vistaPageReady.postMessage(%lu)));};"
         "const observer=new MutationObserver(ready);observer.observe(root,{attributeFilter:['data-vista-page-ready']});ready();})();",
         (unsigned long)self.preparation];
    [web evaluateJavaScript:signal completionHandler:nil];
}

- (void)showFirstScreen:(NSUInteger)attempt {
    if (attempt != self.preparation || !self.awaitingFirstScreen || self.backgrounded) return;
    self.awaitingFirstScreen = NO;
    self.web.accessibilityElementsHidden = NO;
    self.startupCover.hidden = YES;
    [self setNeedsStatusBarAppearanceUpdate];
#if VISTA_IOS_SMOKE
    if (vistaScrollTest()) {
        fprintf(stdout, "VISTA_IOS_SMOKE READY scroll\n");
        fflush(stdout);
    }
    // The simulator must wait for the native handoff, not just Vue's mount marker.
    [self.web evaluateJavaScript:@"document.documentElement.setAttribute('data-vista-ios-presented','')" completionHandler:nil];
#endif
}

- (void)showStartupLoadFailure {
    self.preparation++;
    self.preparing = NO;
    self.awaitingFirstScreen = NO;
    self.reloadAfterPrepare = YES;
    self.status.text = NSLocalizedString(@"Vista could not load.", nil);
    self.retry.hidden = NO;
}

- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (web == self.web && self.awaitingFirstScreen && error.code != NSURLErrorCancelled) [self showStartupLoadFailure];
}

- (void)webView:(WKWebView *)web didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (web == self.web && self.awaitingFirstScreen && error.code != NSURLErrorCancelled) [self showStartupLoadFailure];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)web {
    self.reloadAfterPrepare = YES;
    [self prepareVista];
}
@end

@interface VistaScene : UIResponder <UIWindowSceneDelegate>
@property(nonatomic, strong) UIWindow *window;
@end
@implementation VistaScene
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    if (![scene isKindOfClass:UIWindowScene.class]) return;
#if VISTA_IOS_SMOKE
    Class windowClass = UIWindow.class;
    if ([NSProcessInfo.processInfo.environment[@"VISTA_IOS_DOWNLOAD_TEST"] isEqualToString:@"1"]) windowClass = VistaDownloadProbeWindow.class;
    self.window = [[windowClass alloc] initWithWindowScene:(UIWindowScene *)scene];
#else
    self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
#endif
    self.window.rootViewController = [[VistaController alloc] init];
    [self.window makeKeyAndVisible];
}
- (void)sceneDidEnterBackground:(UIScene *)scene {
    [(VistaController *)self.window.rootViewController setVistaForeground:NO];
#if VISTA_IOS_SMOKE
    fprintf(stdout, "VISTA_IOS_SMOKE BACKGROUND\n");
    fflush(stdout);
#endif
}
- (void)sceneDidBecomeActive:(UIScene *)scene {
    [(VistaController *)self.window.rootViewController setVistaForeground:YES];
}
@end

@interface VistaDelegate : UIResponder <UIApplicationDelegate>
@end
@implementation VistaDelegate
@end

int main(int argc, char **argv) {
    @autoreleasepool { return UIApplicationMain(argc, argv, nil, NSStringFromClass(VistaDelegate.class)); }
}
