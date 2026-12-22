# Local MongoDB on your PC

Use this to run the backend and its local tests on your own computer.
It never touches staging or production. The scripts refuse any address that is not `127.0.0.1` or `localhost`, and any database name that does not start with `maha_local`.

## 1. Start MongoDB

Needs MongoDB Community Server (it must run as a replica set, because orders use transactions).

```
C:\Users\Dell\mongodb\bin\mongod.exe --replSet rs0 --bind_ip 127.0.0.1 --port 27017 --dbpath C:\Users\Dell\mongodb\data
```

Leave this window open.

## 2. One time only: start the replica set

Already done on this PC. On a new PC, run this once:

```
mongosh --eval "rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27017'}]})"
```

## 3. Sample data and users

From the `maha-backend` folder:

```
npm run local:setup
npm run local:users
npm run local:users -- someone@example.com admin
npm run local:show -- someone@example.com
npm run local:coverage -- --fake
```

- `local:setup` creates the collections and indexes, the 4 sample products and the center point. Safe to run again. A center you already set is kept.
- `local:users` lists the users. With an email and a role (`user`, `admin`, `delivery-agent`) it changes the role and marks the phone verified and the profile complete, so the user can place orders.
- `local:show` prints one user's addresses, orders, payments and delivery rows.
- `local:coverage` loads (`--fake` or a GeoJSON file) or removes (`--off`) the delivery area.

## 4. Run the API

```
npm run dev:local
```

Check it: open `http://127.0.0.1:4000/ready`. It should answer `{"status":"ok","database":"mongodb"}`.
Stop it with Ctrl+C.

## 5. Tests

```
npm test            (no database needed)
npm run test:local  (needs the local MongoDB)
```

`test:local` makes a fresh database named `maha_local_test_<number>` for each test file and deletes it at the end.

`npm run test:mongo` (Naveen's checks) reads `MONGODB_URI` from your shell first. To keep it on your PC, set it in the same window:

```
$env:MONGODB_URI = "mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true"
npm run test:mongo
```

## 6. Compass

Open MongoDB Compass and connect to:

```
mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true
```

Look at the database `maha_local`.

## 7. Reset

To start again with empty data, delete the database in Compass (`maha_local`, then Drop Database), or run:

```
mongosh --eval "db.getSiblingDB('maha_local').dropDatabase()"
```

Then run `npm run local:setup` again.

## 8. Stop

Press Ctrl+C in the `mongod` window. Your data stays in `C:\Users\Dell\mongodb\data`. To remove all local data, stop `mongod` and delete that folder.
