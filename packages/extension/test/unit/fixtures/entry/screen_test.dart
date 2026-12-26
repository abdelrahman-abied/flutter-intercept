// Run by test/unit/entry.screen.test.ts in a scratch Flutter project, beside the generated screen_flutter.dart.
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../.dart_tool/flutter_intercept/screen_flutter.dart';

const _walk = Duration(milliseconds: 60); // longer than the 50 ms between two walks

/// What a request opened now is told when its trace is sent 100 ms later.
String? now() {
  sleep(_walk);
  return screenName(screenNow());
}

class Asks extends StatefulWidget {
  const Asks(this.onSeen, {super.key});
  final void Function(Object?) onSeen;
  @override
  State<Asks> createState() => _AsksState();
}

class _AsksState extends State<Asks> {
  @override
  void initState() {
    super.initState();
    widget.onSeen(screenNow());
  }

  @override
  Widget build(BuildContext context) => const SizedBox();
}

class CartPage extends StatelessWidget {
  const CartPage({super.key, this.child = const SizedBox()});
  final Widget child;
  @override
  Widget build(BuildContext context) => Scaffold(body: child);
}

int visits = 0;

/// Counts how often its element is walked over.
class Counted extends StatelessWidget {
  const Counted({super.key});
  @override
  StatelessElement createElement() => CountedElement(this);
  @override
  Widget build(BuildContext context) => const SizedBox();
}

class CountedElement extends StatelessElement {
  CountedElement(super.widget);
  @override
  void debugVisitOnstageChildren(ElementVisitor visitor) {
    visits++;
    super.debugVisitOnstageChildren(visitor);
  }
}

class BadSettings extends RouteSettings {
  static bool armed = false; // Flutter asks for the name too
  @override
  String? get name => armed ? throw StateError('no name for you') : null;
}

class Told extends NavigatorObserver {
  int calls = 0;
  void Function()? inside;
  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) {
    calls++;
    inside?.call();
  }

  @override
  void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) {
    calls++;
    inside?.call();
  }

  @override
  void didRemove(Route<dynamic> route, Route<dynamic>? previousRoute) => calls++;
  @override
  void didReplace({Route<dynamic>? newRoute, Route<dynamic>? oldRoute}) => calls++;
}

void main() {
  late GlobalKey<NavigatorState> key;
  NavigatorState nav() => key.currentState!;
  Future<void> app(WidgetTester t, {Widget home = const Text('home'), List<NavigatorObserver> observers = const []}) async {
    key = GlobalKey<NavigatorState>();
    await t.pumpWidget(MaterialApp(
      navigatorKey: key,
      navigatorObservers: observers,
      home: home,
      routes: {'/profile': (_) => const Text('profile'), '/orders': (_) => const Text('orders')},
    ));
  }

  testWidgets('no tree yet: no name, and no error', (t) async {
    expect(now(), isNull);
    expect(screenName(null), isNull);
    expect(screenName('something else'), isNull);
  });

  testWidgets('push, the same route twice, pop, in the same turn and later', (t) async {
    await app(t);
    expect(now(), '/');
    nav().pushNamed('/profile');
    expect(now(), '/profile');
    await t.pumpAndSettle();
    expect(now(), '/profile');
    nav().pushNamed('/orders');
    await t.pumpAndSettle();
    nav().pushNamed('/orders');
    await t.pumpAndSettle();
    expect(now(), '/orders');
    nav().pop();
    await t.pumpAndSettle();
    expect(now(), '/orders');
    nav().pop();
    expect(now(), '/profile');
    await t.pump(const Duration(milliseconds: 16));
    expect(now(), '/profile'); // /orders is still sliding away
  });

  testWidgets('reading changes nothing: no pop, no notice, also while the navigator is locked', (t) async {
    final told = Told();
    await app(t, observers: [told]);
    nav().pushNamed('/profile');
    await t.pumpAndSettle();
    final before = told.calls;
    expect(now(), '/profile');
    expect(told.calls, before);
    expect(nav().canPop(), isTrue);
    expect(find.text('profile'), findsOneWidget);
    // The navigator tells its observers with its lock held.
    final names = <String?>[];
    told.inside = () => names.add(now());
    nav().pushNamed('/orders');
    await t.pumpAndSettle();
    nav().pop();
    await t.pumpAndSettle();
    expect(names, ['/orders', '/profile']);
    expect(told.calls, before + 2);
  });

  testWidgets("a request in a new page's initState", (t) async {
    await app(t);
    Object? seen;
    nav().push(MaterialPageRoute<void>(builder: (_) => CartPage(child: Asks((s) => seen = s))));
    await t.pump();
    await t.runAsync(() => Future<void>.delayed(_walk));
    expect(screenName(seen), 'CartPage');
  });

  testWidgets('named before the app moved on to the next page', (t) async {
    Object? seen;
    sleep(_walk); // the walk of the test before
    await app(t, home: Asks((s) => seen = s));
    await t.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 5)));
    nav().pushReplacementNamed('/orders');
    await t.pumpAndSettle();
    sleep(_walk);
    expect(screenName(seen), '/');
  });

  testWidgets('dialogs and sheets', (t) async {
    await app(t);
    nav().pushNamed('/profile');
    await t.pumpAndSettle();
    final context = nav().overlay!.context;
    showDialog<void>(context: context, builder: (_) => const Dialog(child: Text('d')));
    expect(now(), '/profile'); // same turn
    await t.pumpAndSettle();
    expect(now(), '/profile');
    showModalBottomSheet<void>(context: context, builder: (_) => const Text('s'));
    await t.pumpAndSettle();
    expect(now(), '/profile');
    showDialog<void>(context: context, routeSettings: const RouteSettings(name: 'delete'), builder: (_) => const Dialog(child: Text('d')));
    await t.pumpAndSettle();
    expect(now(), 'delete');
    nav().pop();
    nav().pop();
    nav().pop();
    await t.pumpAndSettle();
    expect(now(), '/profile');
    nav().pop();
    // The closed page is still on stage under the dialog: it isn't the screen any more.
    showDialog<void>(context: context, builder: (_) => const Dialog(child: Text('d')));
    await t.pump(const Duration(milliseconds: 16));
    expect(now(), '/');
  });

  testWidgets('a page without a name: the class of its widget, not of what is around it', (t) async {
    await app(t);
    Future<String?> page(WidgetBuilder builder) async {
      nav().push(MaterialPageRoute<void>(builder: builder));
      await t.pumpAndSettle();
      final name = now();
      nav().pop();
      await t.pumpAndSettle();
      return name;
    }

    expect(await page((_) => const CartPage()), 'CartPage');
    expect(await page((_) => Theme(data: ThemeData.dark(), child: SafeArea(child: Builder(builder: (_) => const CartPage())))), 'CartPage');
    expect(await page((_) => const Material(child: Center(child: CartPage()))), 'CartPage');
    expect(await page((_) => const Scaffold()), 'Scaffold');
    expect(await page((_) => const SizedBox()), isNull); // nothing to name it by
    nav().push(MaterialPageRoute<void>(builder: (_) => const CartPage()));
    await t.pumpAndSettle();
    showDialog<void>(context: nav().overlay!.context, builder: (_) => const Dialog(child: Text('d')));
    await t.pumpAndSettle();
    expect(now(), 'CartPage');
  });

  testWidgets('arguments never show: not the object, not a query or fragment in the name', (t) async {
    await app(t);
    nav().push(MaterialPageRoute<void>(
        settings: const RouteSettings(name: '/search?user=SECRET', arguments: 'SECRET'), builder: (_) => const Text('x')));
    await t.pumpAndSettle();
    expect(now(), '/search');
    for (final name in ['/callback#access_token=SECRET&state=1', '/callback#a?b=SECRET', '/callback?a=SECRET#b']) {
      nav().push(MaterialPageRoute<void>(settings: RouteSettings(name: name), builder: (_) => const Text('x')));
      await t.pumpAndSettle();
      expect(now(), '/callback');
    }
    nav().push(MaterialPageRoute<void>(settings: RouteSettings(name: '/' + 'x' * 500), builder: (_) => const Text('x')));
    await t.pumpAndSettle();
    expect(now(), hasLength(200));
  });

  testWidgets('the innermost navigator on stage; kept-alive tabs are skipped', (t) async {
    Widget tab(int i) => Navigator(
        onGenerateRoute: (_) => MaterialPageRoute<void>(settings: RouteSettings(name: 'tab$i'), builder: (_) => Text('$i')));
    Widget off(int i, bool on) => IgnorePointer(ignoring: !on, child: TickerMode(enabled: on, child: tab(i)));
    for (final shell in <Widget Function(int)>[
      (index) => IndexedStack(index: index, children: [tab(0), tab(1)]),
      (index) => Stack(children: [for (var i = 0; i < 2; i++) Offstage(offstage: i != index, child: tab(i))]),
      (index) => Stack(children: [for (var i = 0; i < 2; i++) Visibility(visible: i == index, maintainState: true, child: tab(i))]),
      (index) => Stack(children: [for (var i = 0; i < 2; i++) Visibility.maintain(visible: i == index, child: tab(i))]),
      (index) => Stack(children: [for (var i = 0; i < 2; i++) off(i, i == index)]),
    ]) {
      final index = ValueNotifier<int>(0);
      await app(t, home: ValueListenableBuilder<int>(valueListenable: index, builder: (_, i, __) => shell(i)));
      await t.pumpAndSettle();
      expect(now(), 'tab0');
      index.value = 1;
      await t.pumpAndSettle();
      expect(now(), 'tab1');
      nav().pushNamed('/orders'); // over the tabs
      await t.pump(const Duration(milliseconds: 16));
      expect(now(), '/orders');
      await t.pumpWidget(const SizedBox());
    }
  });

  testWidgets('what a hidden Visibility shows instead is on stage', (t) async {
    Widget named(String name) =>
        Navigator(onGenerateRoute: (_) => MaterialPageRoute<void>(settings: RouteSettings(name: name), builder: (_) => Text(name)));
    await app(t, home: Visibility(visible: false, replacement: named('login'), child: named('inside')));
    await t.pumpAndSettle();
    expect(now(), 'login');
  });

  testWidgets('one walk per 50 ms, and a push in between is still seen', (t) async {
    await app(t, home: const Counted());
    sleep(_walk);
    visits = 0;
    final first = screenNow();
    expect(visits, 1);
    for (var i = 0; i < 20; i++) {
      expect(screenNow(), same(first));
    }
    nav().pushNamed('/orders');
    final pushed = screenNow();
    expect(visits, 1);
    expect(screenName(first), '/');
    expect(screenName(pushed), '/orders');
    expect(visits, 1);
  });

  testWidgets('at most 20 000 elements; the page keeps its name', (t) async {
    await app(t, home: SingleChildScrollView(child: Column(children: [for (var i = 0; i < 15000; i++) const Counted()])));
    sleep(_walk);
    visits = 0;
    expect(screenName(screenNow()), '/');
    expect(visits, inInclusiveRange(5000, 10000)); // each of them stands for two elements
  });

  testWidgets('a route that throws when asked costs the name only', (t) async {
    await app(t);
    nav().push(MaterialPageRoute<void>(settings: BadSettings(), builder: (_) => const CartPage()));
    await t.pumpAndSettle();
    expect(now(), 'CartPage');
    BadSettings.armed = true;
    final name = now();
    BadSettings.armed = false;
    expect(name, isNull);
    expect(t.takeException(), isNull);
  });
}
