import 'dart:async';
import 'package:flutter/material.dart';
import 'src/api.dart';
import 'src/models.dart';

final api = Api();
final repo = OrderRepo(api);
final screen = ValueNotifier<Widget>(const Text('start'));

class ProfileText extends StatelessWidget {
  const ProfileText(this.user, {super.key});
  final User user;
  @override
  Widget build(BuildContext context) => Text(user.city!); // null check in build, long after the request
}

class ProfileLoader extends StatelessWidget {
  const ProfileLoader(this.future, {super.key});
  final Future<User> future;
  @override
  Widget build(BuildContext context) => FutureBuilder<User>(
        future: future,
        builder: (context, snap) => snap.connectionState == ConnectionState.done ? Text(snap.data!.name) : const Text('…'),
      );
}

class ItemsLoader extends StatefulWidget {
  const ItemsLoader(this.path, {super.key});
  final String path;
  @override
  State<ItemsLoader> createState() => _ItemsLoaderState();
}

class _ItemsLoaderState extends State<ItemsLoader> {
  List<dynamic>? items;
  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final l = await api.list(widget.path);
    setState(() => items = l);
  }

  @override
  Widget build(BuildContext context) =>
      items == null ? const Text('…') : Text((items!.first as Map<String, dynamic>)['title'] as String);
}

class Counter {
  late final String token;
  String read() => token;
}

Future<void> noise() async {
  await Future.wait([for (var i = 0; i < 4; i++) api.text('/noise/$i')]);
}

typedef Case = (String, FutureOr<void> Function());

final List<Case> cases = [
  // name, then what happens. The expected request is in harness.mjs.
  ('cast-await', () { api.user('/users/1'); }),
  ('cast-implicit-2-layers', () { repo.order('/orders/7'); }),
  ('cast-then', () { api.productThen('/products/3'); }),
  ('parallel-one-bad', () { Future.wait([api.user('/users/ok1'), api.user('/users/bad'), api.user('/users/ok2')]); }),
  ('isolate-parse', () { api.userInIsolate('/users/iso'); }),
  ('html-500-format', () { api.user('/broken/html'); }),
  ('dio-404', () { repo.order('/orders/missing'); }),
  ('refused', () { http_refused(); }),
  ('timeout', () { api.text('/slow').timeout(const Duration(milliseconds: 300)); }),
  ('futurebuilder-data-null', () { screen.value = ProfileLoader(api.user('/users/fb'), key: UniqueKey()); }),
  ('empty-list-in-build', () { screen.value = ItemsLoader('/items/empty', key: UniqueKey()); }),
  ('null-field-in-build', () { screen.value = ItemsLoader('/items/nulltitle', key: UniqueKey()); }),
  ('null-in-build-late', () async {
    final u = await api.user('/users/nocity');
    await noise();
    await Future<void>.delayed(const Duration(milliseconds: 400));
    screen.value = ProfileText(u, key: UniqueKey());
  }),
  // Not caused by a response: nothing should be linked with confidence.
  ('unrelated-late-init', () async { await noise(); Timer(const Duration(milliseconds: 20), () => Counter().read()); }),
  ('unrelated-overflow', () async { await noise(); screen.value = Row(textDirection: TextDirection.ltr, key: UniqueKey(), children: const [SizedBox(width: 5000, height: 10)]); }),
  ('unrelated-same-fn', () async { await api.user('/users/ok3'); throw StateError('No selected tab'); }),
];

// ignore: non_constant_identifier_names
Future<void> http_refused() async {
  await api.dio.get<void>('http://127.0.0.1:1/refused');
}

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(Directionality(textDirection: TextDirection.ltr, child: Center(child: ValueListenableBuilder<Widget>(valueListenable: screen, builder: (_, w, _) => w))));
  await Future<void>.delayed(const Duration(seconds: 2));
  if (const bool.fromEnvironment('NOISE')) {
    var n = 0;
    Timer.periodic(const Duration(milliseconds: 100), (_) { n++; api.user('/users/poll$n'); if (n % 3 == 0) repo.order('/orders/poll$n'); if (n % 2 == 0) api.list('/items/poll$n'); });
  }
  for (final (name, run) in cases) {
    debugPrint('@@CASE $name');
    run();
    await Future<void>.delayed(const Duration(milliseconds: 1600));
    screen.value = const Text('idle');
    await Future<void>.delayed(const Duration(milliseconds: 200));
  }
  debugPrint('@@DONE');
}
